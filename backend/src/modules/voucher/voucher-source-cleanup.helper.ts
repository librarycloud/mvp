import { AppError } from "../../common/errors/app-error.js";
import { VOUCHER_STATUS } from "../../common/status-codes.js";

/**
 * Verifies no completed bank reconciliation locks the voucher,
 * soft-deletes active draft reconciliation matches for it,
 * and optionally clears bankTransaction / voucherSource links.
 */
export async function assertAndCleanVoucherReconciliation(
  tx: any,
  voucherId: number,
  options: { clearBankTransactions?: boolean; clearVoucherSources?: boolean; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  const clearBankTransactions = options.clearBankTransactions ?? true;
  const clearVoucherSources = options.clearVoucherSources ?? true;

  if (typeof tx.bankReconciliationMatch?.findMany === "function") {
    const matches = await tx.bankReconciliationMatch.findMany({
      where: { deletedAt: null, voucherEntry: { voucherId } },
      select: { id: true, reconciliation: { select: { status: true } } },
    });
    if (matches.some((m: { reconciliation?: { status: number } | null }) => m.reconciliation?.status === 1)) {
      throw new AppError(
        "BANK_RECONCILIATION_COMPLETED",
        "关联凭证已在已完成的银行对账单中核对完成，请先重新打开对账单后再撤销",
        409,
      );
    }
    if (matches.length && typeof tx.bankReconciliationMatch?.updateMany === "function") {
      await tx.bankReconciliationMatch.updateMany({
        where: { id: { in: matches.map((m: { id: number }) => m.id) }, deletedAt: null },
        data: { deletedAt: now },
      });
    }
  }

  if (clearBankTransactions && typeof tx.bankTransaction?.updateMany === "function") {
    await tx.bankTransaction.updateMany({
      where: { voucherId, deletedAt: null },
      data: { voucherId: null },
    });
  }

  if (clearVoucherSources && typeof tx.voucherSource?.updateMany === "function") {
    await tx.voucherSource.updateMany({
      where: { voucherId, deletedAt: null },
      data: { deletedAt: now },
    });
  }
}

/**
 * Soft-deletes non-cashier-sign accounting events associated with a cancelled/voided voucher.
 */
export async function softDeleteVoucherEvents(
  tx: any,
  voucherId: number,
  options: { eventType?: string; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  if (typeof tx.accountingEvent?.updateMany !== "function") return;
  await tx.accountingEvent.updateMany({
    where: {
      voucherId,
      deletedAt: null,
      ...(options.eventType ? { eventType: options.eventType } : { eventType: { not: "CASHIER_SIGN" } }),
    },
    data: { deletedAt: now },
  });
}

/**
 * Atomically voids a posted voucher on source cancellation and cleans up
 * reconciliation matches, bank bindings, voucher sources, and accounting events.
 */
export async function voidSourceManagedVoucher(
  tx: any,
  voucherId: number,
  actorId: number,
  reason: string,
  options: { eventType?: string; clearBankTransactions?: boolean; now?: Date } = {},
) {
  const now = options.now ?? new Date();
  await assertAndCleanVoucherReconciliation(tx, voucherId, {
    clearBankTransactions: options.clearBankTransactions ?? true,
    clearVoucherSources: true,
    now,
  });

  if (typeof tx.voucher?.updateMany === "function") {
    const res = await tx.voucher.updateMany({
      where: { id: voucherId, status: { not: VOUCHER_STATUS.VOID }, deletedAt: null },
      data: {
        status: VOUCHER_STATUS.VOID,
        voidById: actorId,
        voidAt: now,
        voidReason: reason,
      },
    });
    if (res.count === 0 && typeof tx.voucher?.findFirst === "function") {
      const existing = await tx.voucher.findFirst({ where: { id: voucherId, deletedAt: null }, select: { status: true } });
      if (!existing) throw new AppError("VOUCHER_NOT_FOUND", "关联凭证不存在", 404);
    }
  } else if (typeof tx.voucher?.update === "function") {
    await tx.voucher.update({
      where: { id: voucherId },
      data: {
        status: VOUCHER_STATUS.VOID,
        voidById: actorId,
        voidAt: now,
        voidReason: reason,
      },
    });
  }

  await softDeleteVoucherEvents(tx, voucherId, { ...(options.eventType ? { eventType: options.eventType } : {}), now });
}
