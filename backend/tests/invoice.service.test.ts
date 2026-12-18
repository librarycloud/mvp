import { describe, expect, it, vi } from "vitest";
import { Prisma } from "../src/generated/prisma/client.js";
import { InvoiceService } from "../src/modules/invoice/invoice.service.js";
import { XmlInvoiceParser } from "../src/modules/invoice/xml-invoice-parser.js";
import { invoiceXml } from "./fixtures/invoice-xml.js";
import { FakeInvoiceRepository } from "./helpers/fake-invoice-repository.js";
import { MemoryFileStorage } from "./helpers/memory-file-storage.js";

const context = { actorId: 1 };

describe("InvoiceService", () => {
  it("skips a repeated seller and invoice number", async () => {
    const repository = new FakeInvoiceRepository();
    const service = new InvoiceService(repository, new XmlInvoiceParser(), new MemoryFileStorage());
    const file = { originalName: "invoice.xml", data: Buffer.from(invoiceXml()) };

    const first = await service.importXml(file, context);
    const second = await service.importXml(file, context);

    expect(first).toMatchObject({ duplicate: false, itemCount: 2 });
    expect(second).toMatchObject({ duplicate: true, itemCount: 0, invoiceId: first.invoiceId });
  });

  it("cleans up a newly stored file when persistence fails", async () => {
    const repository = new FakeInvoiceRepository();
    repository.failImport = true;
    const storage = new MemoryFileStorage();
    const service = new InvoiceService(repository, new XmlInvoiceParser(), storage);

    await expect(
      service.importXml({ originalName: "invoice.xml", data: Buffer.from(invoiceXml()) }, context),
    ).rejects.toThrow("Database failure");
    expect(storage.files.size).toBe(0);
    expect(storage.removed).toHaveLength(1);
  });

  it("continues a batch when one XML file is invalid", async () => {
    const service = new InvoiceService(
      new FakeInvoiceRepository(),
      new XmlInvoiceParser(),
      new MemoryFileStorage(),
    );

    const result = await service.importXmlBatch([
      { originalName: "valid.xml", data: Buffer.from(invoiceXml("BATCH-VALID-001")) },
      { originalName: "invalid.xml", data: Buffer.from("<invalid>") },
    ], context);

    expect(result).toMatchObject({
      totalCount: 2,
      successCount: 1,
      skippedCount: 0,
      failedCount: 1,
      results: [{ fileName: "valid.xml", invoiceNumber: "BATCH-VALID-001" }],
      errors: [{ fileName: "invalid.xml" }],
    });
  });

  it("uses the explicit posting date to resolve the accounting period", async () => {
    let resolvedDate: Date | undefined;
    const service = new InvoiceService(
      new FakeInvoiceRepository(),
      new XmlInvoiceParser(),
      new MemoryFileStorage(),
      { findByPostingDate: async (date) => { resolvedDate = date; return null; } },
    );
    const postingDate = new Date(Date.UTC(2026, 7, 1));

    await service.importXml(
      { originalName: "invoice.xml", data: Buffer.from(invoiceXml()) },
      { ...context, postingDate },
    );

    expect(resolvedDate).toEqual(postingDate);
  });

  it("falls back to the invoice issue date when no posting date is supplied", async () => {
    let resolvedDate: Date | undefined;
    const service = new InvoiceService(
      new FakeInvoiceRepository(),
      new XmlInvoiceParser(),
      new MemoryFileStorage(),
      { findByPostingDate: async (date) => { resolvedDate = date; return null; } },
    );

    await service.importXml(
      { originalName: "invoice.xml", data: Buffer.from(invoiceXml()) },
      context,
    );

    expect(resolvedDate).toEqual(new Date(Date.UTC(2026, 6, 1, 10, 20, 30)));
  });

  it("links and unlinks one invoice with multiple existing vouchers", async () => {
    const repository = new FakeInvoiceRepository();
    const service = new InvoiceService(repository, new XmlInvoiceParser(), new MemoryFileStorage());
    const imported = await service.importXml({ originalName: "invoice.xml", data: Buffer.from(invoiceXml()) }, context);

    await service.linkVoucher(imported.invoiceId, 101, context.actorId);
    await service.linkVoucher(imported.invoiceId, 102, context.actorId);
    expect(repository.voucherLinks).toEqual([
      { invoiceId: imported.invoiceId, voucherId: 101, actorId: context.actorId },
      { invoiceId: imported.invoiceId, voucherId: 102, actorId: context.actorId },
    ]);

    await service.unlinkVoucher(imported.invoiceId, 101, context.actorId);
    expect(repository.voucherLinks).toEqual([
      { invoiceId: imported.invoiceId, voucherId: 102, actorId: context.actorId },
    ]);
  });

  it("rejects an issued invoice whose buyer differs from the approved request", async () => {
    const tx = {
      salesInvoiceRequest: { findFirst: async () => ({ id: 1, status: 1, buyerIdNum: "BUYER-A", buyerName: "客户甲", invoiceType: "ORDINARY", amountWithoutTax: new Prisma.Decimal("100"), taxAmount: new Prisma.Decimal("6"), amountIncludingTax: new Prisma.Decimal("106") }) },
      invoice: { findFirst: async () => ({ id: 9, status: 1, direction: "SALE", buyerIdNum: "BUYER-B", buyerName: "客户乙", invoiceType: "ORDINARY", totalAmountWithoutTax: new Prisma.Decimal("100"), totalTaxAmount: new Prisma.Decimal("6"), totalTaxIncludedAmount: new Prisma.Decimal("106") }) },
    };
    const prisma = { $transaction: async (work: (client: typeof tx) => unknown) => work(tx) } as any;
    const service = new InvoiceService(new FakeInvoiceRepository(), new XmlInvoiceParser(), new MemoryFileStorage(), undefined, prisma);

    await expect(service.issueSalesRequest(1, 9, 1)).rejects.toMatchObject({ code: "SALES_INVOICE_BUYER_MISMATCH" });
  });

  it("automatically generates a purchase voucher with expense and input tax entries", async () => {
    const createdVoucher = { id: 100, voucherNo: "2026-000001" };
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ next_value: 1 }],
      accountingPeriod: {
        findFirst: async () => ({ id: 7, year: 2026, month: 7 }),
      },
      voucherSequence: { update: async () => {} },
      invoice: {
        findFirst: async () => ({
          id: 1,
          direction: "PURCHASE",
          invoiceNumber: "INV-001",
          sellerName: "办公用品公司",
          totalAmountWithoutTax: new Prisma.Decimal("1000"),
          totalTaxAmount: new Prisma.Decimal("130"),
          totalTaxIncludedAmount: new Prisma.Decimal("1130"),
          issueDate: new Date("2026-07-15"),
          voucherId: null,
        }),
        update: async () => {},
      },
      account: {
        findFirst: async ({ where }: any) => {
          const prefix = typeof where.code === "object" ? where.code?.startsWith : where.code;
          if (prefix?.startsWith?.("6602") || prefix === "6602") return { id: 601, code: "6602", name: "管理费用" };
          if (prefix?.startsWith?.("22210101") || prefix === "22210101" || prefix === "2221") return { id: 221, code: "22210101", name: "进项税额" };
          if (prefix?.startsWith?.("2202") || prefix === "2202") return { id: 202, code: "2202", name: "应付账款" };
          return null;
        },
      },
      voucher: {
        create: async ({ data }: any) => {
          expect(data.totalDebit.toString()).toBe("1130");
          expect(data.entries.create).toHaveLength(3);
          return createdVoucher;
        },
      },
      voucherSource: { create: async () => {} },
      accountingEvent: { create: async () => {} },
    };
    const prisma = { $transaction: async (work: any) => work(tx) } as any;
    const service = new InvoiceService(new FakeInvoiceRepository(), new XmlInvoiceParser(), new MemoryFileStorage(), undefined, prisma);

    const voucher = await service.generateVoucher(1, {}, { actorId: 1, role: "ACCOUNTANT" });
    expect(voucher).toEqual(createdVoucher);
  });

  it("automatically generates a sale voucher using 22210107 output VAT account", async () => {
    const createdVoucher = { id: 101, voucherNo: "2026-000002" };
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ next_value: 2 }],
      accountingPeriod: {
        findFirst: async () => ({ id: 7, year: 2026, month: 7 }),
      },
      voucherSequence: { update: async () => {} },
      invoice: {
        findFirst: async () => ({
          id: 2,
          direction: "SALE",
          invoiceNumber: "SALE-001",
          buyerName: "客户甲公司",
          totalAmountWithoutTax: new Prisma.Decimal("1000"),
          totalTaxAmount: new Prisma.Decimal("60"),
          totalTaxIncludedAmount: new Prisma.Decimal("1060"),
          issueDate: new Date("2026-07-20"),
          voucherId: null,
        }),
        update: async () => {},
      },
      account: {
        findFirst: async ({ where }: any) => {
          const prefix = typeof where.code === "object" ? where.code?.startsWith : where.code;
          if (prefix === "1122") return { id: 1122, code: "1122", name: "应收账款" };
          if (prefix === "6001") return { id: 6001, code: "6001", name: "主营业务收入" };
          if (prefix === "22210107") return { id: 22107, code: "22210107", name: "销项税额" };
          if (prefix === "22210102") return { id: 22102, code: "22210102", name: "销项税额抵减" };
          return null;
        },
      },
      voucher: {
        create: async ({ data }: any) => {
          expect(data.totalDebit.toString()).toBe("1060");
          expect(data.entries.create[2].accountId).toBe(22107);
          return createdVoucher;
        },
      },
      voucherSource: { create: async () => {} },
      accountingEvent: { create: async () => {} },
    };
    const prisma = { $transaction: async (work: any) => work(tx) } as any;
    const service = new InvoiceService(new FakeInvoiceRepository(), new XmlInvoiceParser(), new MemoryFileStorage(), undefined, prisma);

    const voucher = await service.generateVoucher(2, {}, { actorId: 1, role: "ACCOUNTANT" });
    expect(voucher).toEqual(createdVoucher);
  });

  it("cancels and voids an invoice-generated voucher cleanly", async () => {
    const voucherUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const eventUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const sourceUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const invoiceUpdate = vi.fn().mockResolvedValue({});
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      invoice: {
        findFirst: vi.fn().mockResolvedValue({ id: 5, invoiceNumber: "INV-5", reimbursementId: null, voucherId: 88 }),
        update: invoiceUpdate,
      },
      voucher: {
        findFirst: vi.fn().mockResolvedValue({ id: 88, voucherNo: "2026-000088", status: 2, sourceType: "INVOICE", periodId: 7 }),
        updateMany: voucherUpdateMany,
      },
      accountingEvent: {
        findFirst: vi.fn().mockResolvedValue({ id: 301 }),
        updateMany: eventUpdateMany,
      },
      accountingPeriod: {
        findFirst: vi.fn().mockResolvedValue({ status: 0 }),
      },
      voucherSource: {
        updateMany: sourceUpdateMany,
        findFirst: vi.fn().mockResolvedValue(null),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 1 }) },
    };
    const prisma = { $transaction: async (work: any) => work(tx) } as any;
    const service = new InvoiceService(new FakeInvoiceRepository(), new XmlInvoiceParser(), new MemoryFileStorage(), undefined, prisma);

    const res = await service.cancelVoucher(5, "科目选错", { actorId: 1, role: "ADMIN" });
    expect(res).toEqual({ invoiceId: 5, voidedVoucherId: 88, voidedVoucherNo: "2026-000088", status: "CANCELLED" });
    expect(voucherUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 3, voidReason: "科目选错" }) }));
    expect(eventUpdateMany).toHaveBeenCalled();
    expect(sourceUpdateMany).toHaveBeenCalled();
    expect(invoiceUpdate).toHaveBeenCalledWith({ where: { id: 5 }, data: { voucherId: null } });
  });
});

