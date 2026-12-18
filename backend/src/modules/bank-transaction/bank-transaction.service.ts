import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, PeriodClosedException } from "../../common/errors/app-error.js";
import { canManageAccounting } from "../../common/auth/authorization.js";
import { ACCOUNTING_PERIOD_STATUS, AI_SUGGESTION_STATUS, VOUCHER_STATUS } from "../../common/status-codes.js";
import type { FileStorage } from "../../infrastructure/storage/file-storage.js";
import type { BankFileParser } from "./bank-file-parser.js";
import type {
  BankImportSummary,
  BankTransactionRepository,
} from "./bank-transaction.repository.js";
import type {
  BankImportContext,
  BankTransactionFilter,
} from "./bank-transaction.types.js";
import type { AuthRole } from "../auth/auth.types.js";
import type { AccountingPeriodRepository } from "../accounting-period/accounting-period.types.js";
import { CmbDirectClient } from "./cmb-direct-client.js";
import { getNextVoucherNumber } from "../voucher/voucher-numbering.helper.js";
import { Prisma, type PrismaClient } from "../../generated/prisma/client.js";

export interface BankFetchConfig {
  apiUrl: string;
  userId: string;
  cardNbr: string;
  beginDate: string;
  endDate: string;
  transactionSequence?: string;
  currencyCode?: string;
  queryAcctNbr?: string;
  reserve?: string;
  privateKey: string;
  bankPublicKey: string;
  symKey: string;
}

export interface BankImportFile {
  originalName: string;
  data: Buffer;
}

export class BankTransactionService {
  constructor(
    private readonly repository: BankTransactionRepository,
    private readonly parser: BankFileParser,
    private readonly storage: FileStorage,
    private readonly periodRepository?: Pick<AccountingPeriodRepository, "findByPostingDate">,
    private readonly cmbClient: Pick<CmbDirectClient, "request"> = new CmbDirectClient(),
    private readonly allowedBankHosts: readonly string[] = ["cdc.cmbchina.com"],
    private readonly prisma?: PrismaClient,
  ) {}

  async fetchAndImport(config: BankFetchConfig, context: BankImportContext): Promise<BankImportSummary> {
    const apiUrl = this.validateApiUrl(config.apiUrl);
    const beginDate = this.compactDate(config.beginDate, "开始日期");
    const endDate = this.compactDate(config.endDate, "结束日期");
    if (beginDate > endDate) throw new AppError("INVALID_DATE_RANGE", "开始日期不能晚于结束日期", 400);

    const firstInput = {
      cardNbr: config.cardNbr.trim(),
      beginDate,
      endDate,
      transactionSequence: config.transactionSequence?.trim() || "1",
      currencyCode: config.currencyCode?.trim() || "",
      queryAcctNbr: config.queryAcctNbr?.trim() || "",
      reserve: config.reserve?.trim() || "",
    };
    let nextQueryAcctNbr = firstInput.queryAcctNbr;
    let continuationY1: unknown[] | undefined;
    const allTransactions: unknown[] = [];
    let lastResponse: Record<string, any> | null = null;
    let pages = 0;

    while (pages < 100) {
      const requestBody: Record<string, unknown> = {
        TRANSQUERYBYBREAKPOINT_X1: [{ ...firstInput, queryAcctNbr: nextQueryAcctNbr }],
      };
      if (continuationY1?.length) requestBody.TRANSQUERYBYBREAKPOINT_Y1 = continuationY1;
      let payload: Record<string, any>;
      try {
        payload = await this.cmbClient.request(
          apiUrl,
          "trsQryByBreakPoint",
          requestBody,
          {
            uid: config.userId.trim(),
            privateKey: config.privateKey,
            bankPublicKey: config.bankPublicKey,
            symKey: config.symKey,
          },
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError("BANK_API_ERROR", error instanceof Error ? error.message : "招商银行接口请求失败", 502);
      }
      const responseHead = this.record(this.record(payload.response)?.head) ?? this.record(payload.head);
      const resultCode = this.text(responseHead?.resultcode);
      if (resultCode && resultCode !== "SUC0000") {
        throw new AppError("BANK_API_ERROR", this.text(responseHead?.resultmsg) || `招商银行接口返回错误码 ${resultCode}`, 502);
      }
      lastResponse = this.record(payload.response) ?? this.record(payload) ?? null;
      const body = this.record(lastResponse?.body) ?? lastResponse;
      const pageRows = this.arrayOrSingle(body?.TRANSQUERYBYBREAKPOINT_Z2) ?? this.arrayOrSingle(body?.transQueryByBreakPointZ2) ?? [];
      allTransactions.push(...pageRows);
      const z1 = this.record((this.arrayOrSingle(body?.TRANSQUERYBYBREAKPOINT_Z1) ?? [])[0]);
      if (this.text(z1?.ctnFlag).toUpperCase() !== "Y") break;
      const continuationAccount = this.text(z1?.queryAcctNbr);
      continuationY1 = this.arrayOrSingle(body?.TRANSQUERYBYBREAKPOINT_Y1) ?? undefined;
      if (!continuationAccount || !continuationY1?.length) {
        throw new AppError("BANK_CONTINUATION_INVALID", "招商银行返回了不完整的断点续传信息", 502);
      }
      nextQueryAcctNbr = continuationAccount;
      pages += 1;
    }
    if (pages >= 100) throw new AppError("BANK_CONTINUATION_LIMIT", "招商银行流水续传次数超过安全上限", 502);
    if (!allTransactions.length) throw new AppError("EMPTY_BANK_DATA", "招商银行没有返回交易流水", 400);

    const aggregate = {
      request: {
        body: { TRANSQUERYBYBREAKPOINT_X1: [firstInput] },
        head: { funcode: "trsQryByBreakPoint", userid: config.userId.trim() },
      },
      response: {
        ...(lastResponse ?? {}),
        body: {
          ...(this.record(lastResponse?.body) ?? {}),
          TRANSQUERYBYBREAKPOINT_Z2: allTransactions,
        },
      },
    };
    return this.importFile(
      { originalName: `cmb-trsQryByBreakPoint-${beginDate}-${endDate}.json`, data: Buffer.from(JSON.stringify(aggregate)) },
      context,
    );
  }

  async importFile(file: BankImportFile, context: BankImportContext): Promise<BankImportSummary> {
    const extension = path.extname(file.originalName).slice(1).toLowerCase();
    if (extension !== "xlsx" && extension !== "csv" && extension !== "json") {
      throw new AppError("UNSUPPORTED_BANK_FILE", "仅支持 xlsx、csv 和招商银行 JSON 银行流水文件", 400);
    }
    if (file.data.length === 0) throw new AppError("EMPTY_BANK_FILE", "上传文件为空", 400);

    const parsed = await this.parser.parse(file.data, extension);
    if (parsed.totalCount === 0) throw new AppError("EMPTY_BANK_DATA", "文件中没有银行流水数据", 400);
    const hash = createHash("sha256").update(file.data).digest("hex");
    const storedFile = await this.storage.saveBankImport(extension, hash, file.data);
    try {
      const result = await this.repository.createImport(
        {
          type: extension === "xlsx" ? "BANK_XLSX" : extension === "csv" ? "BANK_CSV" : "BANK_JSON",
          originalName: path.basename(file.originalName),
          storagePath: storedFile.storagePath,
          fileHash: hash,
          totalCount: parsed.totalCount,
          transactions: parsed.transactions,
          errors: parsed.errors,
        },
        context,
      );
      if (!this.periodRepository) return result;
      const warnings = [] as NonNullable<BankImportSummary["periodWarnings"]>;
      for (const transaction of parsed.transactions) {
        const period = await this.periodRepository.findByPostingDate(transaction.transactionTime);
        if (period?.status === ACCOUNTING_PERIOD_STATUS.CLOSED) {
          warnings.push({ code: "ACCOUNTING_PERIOD_CLOSED", message: "该银行流水属于已关账期间。", periodId: period.id, periodCode: period.periodCode, transactionNo: transaction.transactionNo });
        }
      }
      return warnings.length ? { ...result, periodWarnings: warnings } : result;
    } catch (error) {
      if (storedFile.created) await this.storage.remove(storedFile.storagePath);
      throw error;
    }
  }

  async list(filter: BankTransactionFilter) {
    const result = await this.repository.list(filter);
    return {
      ...result,
      page: filter.page,
      pageSize: filter.pageSize,
      totalPages: Math.ceil(result.total / filter.pageSize),
    };
  }

  async getById(id: number) {
    const transaction = await this.repository.findById(id);
    if (!transaction) throw new AppError("BANK_TRANSACTION_NOT_FOUND", "银行流水不存在", 404);
    return transaction;
  }

  async linkVoucher(id: number, voucherId: number, actorId: number) {
    await this.repository.linkVoucher(id, voucherId, actorId);
    return this.getById(id);
  }

  private validateApiUrl(value: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new AppError("INVALID_BANK_API_URL", "招商银行接口地址格式错误", 400);
    }
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || !this.allowedBankHosts.some((host) => host.toLowerCase() === hostname)) {
      throw new AppError("INVALID_BANK_API_URL", "招商银行接口地址必须使用 HTTPS 且位于允许的银行域名", 400);
    }
    return url.toString();
  }

  private compactDate(value: string, label: string): string {
    const compact = value.trim().replaceAll(/[\-/.]/g, "");
    if (!/^\d{8}$/.test(compact)) throw new AppError("INVALID_BANK_DATE", `${label}格式应为 YYYY-MM-DD`, 400);
    const date = new Date(Number(compact.slice(0, 4)), Number(compact.slice(4, 6)) - 1, Number(compact.slice(6, 8)));
    if (date.getFullYear() !== Number(compact.slice(0, 4)) || date.getMonth() !== Number(compact.slice(4, 6)) - 1 || date.getDate() !== Number(compact.slice(6, 8))) {
      throw new AppError("INVALID_BANK_DATE", `${label}不是有效日期`, 400);
    }
    return compact;
  }

  private record(value: unknown): Record<string, any> | null {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : null;
  }

  private arrayOrSingle(value: unknown): unknown[] | null {
    if (Array.isArray(value)) return value;
    return value && typeof value === "object" ? [value] : null;
  }

  private text(value: unknown): string {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  async generateVoucher(
    transactionId: number,
    counterAccountId: number,
    summary?: string,
    actor?: { actorId: number; role: string },
    bankAccountId?: number,
  ) {
    if (!actor?.actorId) {
      throw new AppError("FORBIDDEN", "生成凭证需要有效的操作人身份，请重新登录", 403);
    }
    const prisma = this.database();
    return prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT id FROM bank_transactions WHERE id = ${transactionId} AND deleted_at IS NULL FOR UPDATE`;
      }
      const transaction = await tx.bankTransaction.findFirst({
        where: { id: transactionId, deletedAt: null },
        include: {
          reimbursementPayment: { select: { id: true } },
          taxPayment: { select: { id: true } },
          receivableSettlement: { select: { id: true } },
          payableSettlement: { select: { id: true } },
        },
      });
      if (!transaction) throw new AppError("BANK_TRANSACTION_NOT_FOUND", "银行流水不存在", 404);
      if (transaction.voucherId) throw new AppError("BANK_TRANSACTION_ALREADY_HAS_VOUCHER", "该银行流水已生成记账凭证", 409);
      if (transaction.reimbursementPayment || transaction.taxPayment || transaction.receivableSettlement || transaction.payableSettlement) {
        throw new AppError("BANK_TRANSACTION_ALREADY_USED", "该银行流水已被报销、缴税或往来核销占用，不能重复生单", 409);
      }

      const postingDate = transaction.transactionDate ?? transaction.transactionTime;
      const period = this.periodRepository
        ? await this.periodRepository.findByPostingDate(postingDate)
        : null;
      if (period?.status === ACCOUNTING_PERIOD_STATUS.CLOSED) {
        throw new AppError("ACCOUNTING_PERIOD_CLOSED", "流水发生日期所在会计期间已结账，无法生成凭证", 400);
      }

      const fiscalYear = period?.year ?? postingDate.getFullYear();
      const fiscalPeriod = period?.month ?? postingDate.getMonth() + 1;

      const counterAccount = await tx.account.findFirst({
        where: { id: counterAccountId, deletedAt: null, isEnabled: true, isLeaf: true },
      });
      if (!counterAccount) throw new AppError("ACCOUNT_NOT_FOUND", "对方会计科目不存在、未启用或不是末级科目", 400);

      const bankAccount = bankAccountId
        ? await tx.account.findFirst({
            where: {
              id: bankAccountId,
              deletedAt: null,
              isEnabled: true,
              isLeaf: true,
              OR: [{ code: { startsWith: "1001" } }, { code: { startsWith: "1002" } }, { code: { startsWith: "1012" } }],
            },
          })
        : await tx.account.findFirst({
            where: { code: { startsWith: "1002" }, deletedAt: null, isEnabled: true, isLeaf: true },
            orderBy: { code: "asc" },
          });
      if (!bankAccount) throw new AppError("ACCOUNT_NOT_FOUND", "未找到适用的银行存款或资金科目", 400);

      const amount = new Prisma.Decimal(transaction.amount);
      const absAmount = amount.abs();
      if (absAmount.isZero()) throw new AppError("INVALID_AMOUNT", "银行流水金额不能为零", 400);

      const isInflow = amount.greaterThan(0);
      const finalSummary = summary?.trim() || transaction.summary?.trim() || `${isInflow ? "银行收款" : "银行付款"}-${transaction.transactionNo}`;

      const entries = isInflow
        ? [
            {
              lineNo: 1,
              accountId: bankAccount.id,
              summary: finalSummary,
              debitAmount: absAmount,
              creditAmount: new Prisma.Decimal(0),
            },
            {
              lineNo: 2,
              accountId: counterAccount.id,
              summary: finalSummary,
              debitAmount: new Prisma.Decimal(0),
              creditAmount: absAmount,
            },
          ]
        : [
            {
              lineNo: 1,
              accountId: counterAccount.id,
              summary: finalSummary,
              debitAmount: absAmount,
              creditAmount: new Prisma.Decimal(0),
            },
            {
              lineNo: 2,
              accountId: bankAccount.id,
              summary: finalSummary,
              debitAmount: new Prisma.Decimal(0),
              creditAmount: absAmount,
            },
          ];

      let resolvedPeriodId = period?.id;
      if (!resolvedPeriodId) {
        const p = await tx.accountingPeriod.findFirst({
          where: { year: fiscalYear, month: fiscalPeriod, deletedAt: null },
        });
        if (!p) {
          throw new AppError(
            "ACCOUNTING_PERIOD_NOT_FOUND",
            `流水日期 ${postingDate.toISOString().slice(0, 10)} 所在会计期间（${fiscalYear}年${fiscalPeriod}月）不存在，请先在"会计期间"中创建并开放该期间`,
            400,
          );
        }
        resolvedPeriodId = p.id;
      }

      const sequence = await getNextVoucherNumber(tx, fiscalYear);

      const voucher = await tx.voucher.create({
        data: {
          ...sequence,
          fiscalYear,
          fiscalPeriod,
          voucherDate: postingDate,
          postingDate,
          periodId: resolvedPeriodId,
          summary: finalSummary,
          sourceType: "BANK_TRANSACTION",
          category: isInflow ? "RECEIPT" : "PAYMENT",
          status: VOUCHER_STATUS.POSTED,
          totalDebit: absAmount,
          totalCredit: absAmount,
          createdById: actor.actorId,
          reviewerId: actor.actorId,
          reviewedAt: new Date(),
          postedById: actor.actorId,
          postedAt: new Date(),
          entries: { create: entries },
        },
      });

      await tx.bankTransaction.update({
        where: { id: transactionId },
        data: { voucherId: voucher.id },
      });

      await tx.voucherSource.create({
        data: {
          voucherId: voucher.id,
          bankTransactionId: transactionId,
        },
      });

      await tx.accountingEvent.create({
        data: {
          eventType: "BANK_TRANSACTION_VOUCHER_GENERATED",
          sourceType: "BankTransaction",
          sourceId: transactionId,
          voucherId: voucher.id,
          description: `银行流水【${transaction.transactionNo}】自动生成记账凭证【${voucher.voucherNo}】`,
          createdById: actor.actorId,
        },
      });

      return voucher;
    });
  }

  async cancelVoucher(
    transactionId: number,
    reason: string,
    actor?: { actorId: number; role: AuthRole },
  ) {
    if (!actor?.actorId || !canManageAccounting(actor.role)) {
      throw new AppError("FORBIDDEN", "仅系统管理员或财务主管可以撤销银行流水生成的凭证", 403);
    }
    const trimmed = reason.trim();
    if (!trimmed || trimmed.length > 500) {
      throw new AppError("INVALID_VOID_REASON", "撤销原因不能为空且不能超过500字", 400);
    }
    const prisma = this.database();
    return prisma.$transaction(async (tx) => {
      if (typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT id FROM bank_transactions WHERE id = ${transactionId} AND deleted_at IS NULL FOR UPDATE`;
      }
      const transaction = await tx.bankTransaction.findFirst({
        where: { id: transactionId, deletedAt: null },
        include: {
          voucher: { select: { id: true, voucherNo: true, status: true, periodId: true, sourceType: true } },
          reimbursementPayment: { select: { id: true, reimbursementNo: true } },
          taxPayment: { select: { id: true } },
          receivableSettlement: { select: { id: true, receiptNo: true } },
          payableSettlement: { select: { id: true, paymentNo: true } },
          reconciliationMatches: { where: { deletedAt: null }, take: 1, select: { id: true } },
        },
      });
      if (!transaction) throw new AppError("BANK_TRANSACTION_NOT_FOUND", "银行流水不存在", 404);
      if (!transaction.voucherId || !transaction.voucher) {
        throw new AppError("BANK_TRANSACTION_NOT_VOUCHERED", "该银行流水尚未生成或关联记账凭证", 409);
      }
      if (transaction.reimbursementPayment) {
        throw new AppError(
          "BANK_TRANSACTION_REIMBURSEMENT_MANAGED",
          `该流水已绑定报销单（${transaction.reimbursementPayment.reimbursementNo}），请在「费用报销」模块撤销付款`,
          409,
        );
      }
      if (transaction.taxPayment) {
        throw new AppError("BANK_TRANSACTION_TAX_MANAGED", "该流水已绑定税款缴纳，不能从银行流水直接撤销", 409);
      }
      if (transaction.receivableSettlement || transaction.payableSettlement) {
        throw new AppError("BANK_TRANSACTION_AR_AP_MANAGED", "该流水已绑定往来核销，请在「往来管理」模块撤销核销", 409);
      }
      if (transaction.reconciliationMatches.length > 0) {
        throw new AppError("BANK_TRANSACTION_RECONCILED", "该流水已参与银行对账匹配，请先在「银行对账」取消匹配后再撤销凭证", 409);
      }
      if (typeof (tx as any).bankReconciliationMatch?.findFirst === "function") {
        const voucherMatch = await (tx as any).bankReconciliationMatch.findFirst({
          where: { deletedAt: null, voucherEntry: { voucherId: transaction.voucherId } },
          select: { id: true },
        });
        if (voucherMatch) {
          throw new AppError("BANK_TRANSACTION_RECONCILED", "关联凭证已在「银行对账」完成匹配，请先取消匹配后再撤销", 409);
        }
      }

      if (transaction.voucher.periodId && (tx as any).accountingPeriod?.findFirst) {
        const period = await (tx as any).accountingPeriod.findFirst({
          where: { id: transaction.voucher.periodId, deletedAt: null },
          select: { id: true, periodCode: true, status: true },
        });
        if (period && period.status !== ACCOUNTING_PERIOD_STATUS.OPEN) {
          throw new PeriodClosedException({ periodId: period.id, periodCode: period.periodCode, status: period.status });
        }
      }

      const now = new Date();
      const generatedEvent = await tx.accountingEvent.findFirst({
        where: {
          voucherId: transaction.voucherId,
          sourceType: "BankTransaction",
          sourceId: transactionId,
          deletedAt: null,
        },
        select: { id: true },
      });

      const isBankGenerated = transaction.voucher.sourceType === "BANK_TRANSACTION" || Boolean(generatedEvent);
      let voidedVoucher = false;
      if (isBankGenerated && transaction.voucher.status !== VOUCHER_STATUS.VOID) {
        await tx.voucher.update({
          where: { id: transaction.voucherId },
          data: {
            status: VOUCHER_STATUS.VOID,
            voidById: actor.actorId,
            voidAt: now,
            voidReason: trimmed,
          },
        });
        if (typeof (tx as any).aiSuggestion?.updateMany === "function") {
          await (tx as any).aiSuggestion.updateMany({
            where: { voucherId: transaction.voucherId, deletedAt: null },
            data: { voucherId: null, status: AI_SUGGESTION_STATUS.GENERATED, acceptedAt: null },
          });
        }
        voidedVoucher = true;
      }

      await tx.accountingEvent.updateMany({
        where: {
          voucherId: transaction.voucherId,
          sourceType: "BankTransaction",
          sourceId: transactionId,
          deletedAt: null,
        },
        data: { deletedAt: now },
      });
      await tx.voucherSource.updateMany({
        where: {
          voucherId: transaction.voucherId,
          bankTransactionId: transactionId,
          deletedAt: null,
        },
        data: { deletedAt: now },
      });
      await tx.bankTransaction.update({
        where: { id: transactionId },
        data: { voucherId: null },
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.actorId,
          action: "UPDATE",
          resourceType: "BankTransaction",
          resourceId: transactionId,
          description: voidedVoucher ? "撤销银行流水凭证并作废关联凭证" : "解除银行流水凭证关联",
          beforeData: { voucherId: transaction.voucherId, voucherNo: transaction.voucher.voucherNo },
          afterData: { voucherId: null, voidedVoucher, reason: trimmed },
        },
      });

      return {
        transactionId,
        voucherId: transaction.voucherId,
        voucherNo: transaction.voucher.voucherNo,
        voidedVoucher,
      };
    });
  }

  private database() {
    if (!this.prisma) throw new AppError("SERVICE_UNAVAILABLE", "未配置数据库客户端", 503);
    return this.prisma;
  }
}
