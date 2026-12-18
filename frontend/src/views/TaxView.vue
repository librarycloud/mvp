<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { api } from "../utils/api";
import { useClientPagination } from "../composables/useClientPagination";
import { useAuthStore } from "../stores/auth";
import { todayBusinessDate } from "../utils/date";

type Tab = "input" | "output" | "foundation" | "declarations";
type TaxType = "VAT" | "SURCHARGE" | "CORPORATE_INCOME";
const auth = useAuthStore();
const tab = ref<Tab>("input"); const year = ref(new Date().getFullYear()); const periodType = ref<"MONTH" | "QUARTER" | "YEAR">("MONTH"); const period = ref(new Date().getMonth() + 1);
const rows = ref<any[]>([]); const declarations = ref<any[]>([]); const summary = ref<any>(); const loading = ref(false); const active = ref<any>(); const detailVisible = ref(false); const risks = ref<Array<{ ruleCode: string; ruleName: string; level: "INFO" | "WARN" | "BLOCK"; message: string }>>([]);
const payDialogVisible = ref(false);
const paying = ref(false);
const accounts = ref<any[]>([]);
const availableTaxBankTxs = ref<any[]>([]);
const conflictingTaxBankTxs = ref<any[]>([]);
const payForm = ref({
  amount: "",
  paymentDate: todayBusinessDate(),
  paymentReference: "",
  bankAccountId: "" as number | "",
  bankTransactionId: "" as number | "",
});
const bankAccountOptions = computed(() => {
  const leaf = accounts.value.filter((a: any) => a.isLeaf && a.isEnabled);
  if (payForm.value.bankTransactionId) {
    return leaf.filter((a: any) => a.code.startsWith("1002"));
  }
  const cashAndBank = leaf.filter((a: any) => a.code.startsWith("1002") || a.code.startsWith("1001") || a.code.startsWith("1012"));
  return cashAndBank.length ? cashAndBank : leaf;
});
const simpleMode = ref(true);
const taxProfile = ref<any>();
const lastPeriodType = ref<"MONTH" | "QUARTER" | "YEAR">("MONTH");
const { page, pageSize, total, pagedRows, resetPage } = useClientPagination(rows);
const periodOptions = computed(() => periodType.value === "MONTH" ? 12 : periodType.value === "QUARTER" ? 4 : 0);
const editor = computed(() => ["ADMIN", "FINANCE_MANAGER", "ACCOUNTANT"].includes(auth.user?.role ?? ""));
const manager = computed(() => ["ADMIN", "FINANCE_MANAGER"].includes(auth.user?.role ?? ""));
const payer = computed(() => ["ADMIN", "FINANCE_MANAGER", "CASHIER"].includes(auth.user?.role ?? ""));
const query = () => new URLSearchParams({ periodType: periodType.value, fiscalYear: String(year.value), ...(periodType.value === "YEAR" ? {} : { period: String(period.value) }) });
const money = (value: string | number | null | undefined) => Number(value ?? 0).toFixed(2);
const statusLabel: Record<string, string> = { DRAFT: "草稿", REVIEWED: "已复核", DECLARED: "已申报", PAID: "已缴款" };
const statusType: Record<string, "info" | "warning" | "success"> = { DRAFT: "info", REVIEWED: "warning", DECLARED: "success", PAID: "success" };
const taxTypeLabel: Record<TaxType, string> = { VAT: "增值税", SURCHARGE: "附加税", CORPORATE_INCOME: "企业所得税" };

async function load() {
  resetPage(); loading.value = true;
  try {
    if (tab.value === "foundation") {
      const [foundation, input] = await Promise.all([api.get(`/tax/foundation?${query()}`), api.get<any[]>(`/tax/input-ledger?${query()}`)]);
      summary.value = foundation; rows.value = input;
    } else if (tab.value === "declarations") {
      declarations.value = await api.get<any[]>(`/tax/declarations?${query()}`);
    } else rows.value = await api.get<any[]>(`/tax/${tab.value}-ledger?${query()}`);
  } finally { loading.value = false; }
}
async function loadRisks(id: number) {
  try {
    const res = await api.get<{ risks: Array<{ ruleCode: string; ruleName: string; level: "INFO" | "WARN" | "BLOCK"; message: string }> }>(`/tax/declarations/${id}/risks`);
    risks.value = res.risks ?? [];
  } catch {
    risks.value = [];
  }
}
async function prepare(type: TaxType) {
  const configuredPeriod = type === "CORPORATE_INCOME" ? taxProfile.value?.citFilingPeriod : taxProfile.value?.vatFilingPeriod;
  let filingPeriodType: "MONTH" | "QUARTER" | "YEAR" = type === "CORPORATE_INCOME" && periodType.value === "YEAR" ? "YEAR" : configuredPeriod;
  if (filingPeriodType !== "MONTH" && filingPeriodType !== "QUARTER" && filingPeriodType !== "YEAR") {
    ElMessage.warning("请先在企业资料中确认该税种的申报周期");
    return;
  }
  const selectedMonth = periodType.value === "MONTH" ? period.value : periodType.value === "QUARTER" ? period.value * 3 : Number(todayBusinessDate().slice(5, 7));
  const filingPeriod = filingPeriodType === "MONTH" ? selectedMonth : filingPeriodType === "QUARTER" ? Math.ceil(selectedMonth / 3) : undefined;
  periodType.value = filingPeriodType;
  lastPeriodType.value = filingPeriodType;
  if (filingPeriod !== undefined) period.value = filingPeriod;
  active.value = await api.post<any>("/tax/declarations", { taxType: type, periodType: filingPeriodType, fiscalYear: year.value, ...(filingPeriod === undefined ? {} : { period: filingPeriod }) });
  detailVisible.value = true;
  await Promise.all([load(), loadRisks(active.value.id)]);
  ElMessage.success("申报底稿已生成");
}
async function inspect(row: any) {
  active.value = await api.get(`/tax/declarations/${row.id}`);
  detailVisible.value = true;
  await loadRisks(row.id);
}
function exportDraft() { if (active.value) return api.download(`/tax/declarations/${active.value.id}/export.xlsx`, `税务填报底稿_${taxTypeLabel[active.value.taxType as TaxType]}_${active.value.fiscalYear}.xlsx`); }
async function adjust(line: any) {
  if (!active.value) return;
  const isRate = line.lineCode.includes("RATE") || line.lineCode === "TAX_RATE";
  let result: any;
  try {
    result = await ElMessageBox.prompt(`调整 ${line.lineName}，可填${isRate ? "百分数" : "正数或负数"}`, "税务申报调整", { inputValue: isRate ? String(Number(line.adjustment) * 100) : String(line.adjustment), inputPattern: /^-?\d{1,15}(?:\.\d{1,4})?$/, inputErrorMessage: isRate ? "百分数格式无效" : "金额格式无效" });
  } catch {
    return;
  }
  const adjustmentAmount = isRate ? String(Number(result.value) / 100) : result.value;
  active.value = await api.put(`/tax/declarations/${active.value.id}/lines`, { lines: [{ lineCode: line.lineCode, adjustmentAmount }] });
  await Promise.all([load(), loadRisks(active.value.id)]);
}
async function review() { active.value = await api.post(`/tax/declarations/${active.value.id}/review`); await load(); }
async function declare() {
  let result: any;
  try {
    result = await ElMessageBox.prompt("填写电子税务局返回的实际申报编号或回执编号", "登记税务申报", { inputPattern: /\S+/, inputErrorMessage: "编号不能为空" });
  } catch {
    return;
  }
  active.value = await api.post(`/tax/declarations/${active.value.id}/declare`, { declarationNo: result.value });
  await load();
}
async function openPayDialog() {
  if (!active.value) return;
  const remaining = Math.max(0, Number(active.value.declaredAmount) - (active.value.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount), 0));
  if (!accounts.value.length) {
    accounts.value = await api.get<any[]>("/accounts?tree=false&isEnabled=true");
  }
  const defaultBank = accounts.value.find((a: any) => a.isLeaf && a.isEnabled && a.code === "1002")
    ?? accounts.value.find((a: any) => a.isLeaf && a.isEnabled && a.code.startsWith("1002"))
    ?? accounts.value.find((a: any) => a.isLeaf && a.isEnabled && a.code.startsWith("1001"));
  payForm.value = {
    amount: remaining.toFixed(2),
    paymentDate: todayBusinessDate(),
    paymentReference: "",
    bankAccountId: defaultBank?.id ?? "",
    bankTransactionId: "",
  };
  await refreshTaxBankMatches();
  payDialogVisible.value = true;
}
async function refreshTaxBankMatches() {
  const targetAmount = Number(payForm.value.amount || 0);
  const [unpostedRes, voucheredRes] = await Promise.all([
    api.get<{ items: any[] }>("/bank-transactions?voucherStatus=UNPOSTED&pageSize=100").catch(() => ({ items: [] })),
    api.get<{ items: any[] }>("/bank-transactions?voucherStatus=VOUCHERED&pageSize=100").catch(() => ({ items: [] })),
  ]);
  availableTaxBankTxs.value = (unpostedRes.items ?? []).filter((tx: any) =>
    Number(tx.amount) < 0 && (targetAmount <= 0 || Math.abs(Math.abs(Number(tx.amount)) - targetAmount) < 0.005),
  );
  conflictingTaxBankTxs.value = (voucheredRes.items ?? []).filter((tx: any) =>
    Number(tx.amount) < 0
    && targetAmount > 0
    && Math.abs(Math.abs(Number(tx.amount)) - targetAmount) < 0.005
    && tx.voucher?.status !== 3
    && tx.voucher?.sourceType === "BANK_TRANSACTION",
  );
}
function handleTaxBankTxChange(txId: number | "") {
  if (!txId) return;
  const leaf1002 = accounts.value.filter((a: any) => a.isLeaf && a.isEnabled && a.code.startsWith("1002"));
  if (!leaf1002.some((a: any) => a.id === payForm.value.bankAccountId)) {
    payForm.value.bankAccountId = leaf1002[0]?.id ?? "";
  }
}
async function submitPay() {
  if (!active.value || paying.value) return;
  if (!/^\d{1,15}(?:\.\d{1,4})?$/.test(payForm.value.amount) || Number(payForm.value.amount) <= 0) {
    return ElMessage.warning("请填写大于零的有效缴款金额");
  }
  if (!payForm.value.paymentDate) return ElMessage.warning("请选择缴款日期");
  if (!payForm.value.bankAccountId) return ElMessage.warning("请选择付款银行科目");
  paying.value = true;
  try {
    active.value = await api.post(`/tax/declarations/${active.value.id}/payments`, {
      amount: payForm.value.amount,
      paymentDate: payForm.value.paymentDate,
      ...(payForm.value.paymentReference.trim() ? { paymentReference: payForm.value.paymentReference.trim() } : {}),
      bankAccountId: Number(payForm.value.bankAccountId),
      ...(payForm.value.bankTransactionId ? { bankTransactionId: Number(payForm.value.bankTransactionId) } : {}),
    });
    payDialogVisible.value = false;
    ElMessage.success("税款缴纳已登记并生成记账凭证");
    await load();
  } finally {
    paying.value = false;
  }
}
async function cancelTaxPayment(paymentRow: any) {
  let result: { value: string };
  try {
    result = await ElMessageBox.prompt("请输入撤销缴款原因", "撤销税款缴纳", {
      inputPlaceholder: "例如：重复入账 / 金额填写错误",
      inputValidator: (v) => Boolean(v?.trim()) || "撤销原因不能为空",
    });
  } catch {
    return;
  }
  active.value = await api.post(`/tax/payments/${paymentRow.id}/cancel`, { reason: result.value });
  ElMessage.success("已撤销缴款并作废关联凭证");
  await load();
}
function changeType(next: "MONTH" | "QUARTER" | "YEAR") { if (next !== "YEAR") { const selectedMonth = lastPeriodType.value === "MONTH" ? period.value : lastPeriodType.value === "QUARTER" ? period.value * 3 : Number(todayBusinessDate().slice(5, 7)); period.value = next === "MONTH" ? selectedMonth : Math.ceil(selectedMonth / 3); } lastPeriodType.value = next; load(); }
onMounted(async () => { const profile = await api.get<any>("/company-profile"); taxProfile.value = profile; simpleMode.value = (profile?.operationMode ?? "SIMPLE") === "SIMPLE"; if (profile?.vatFilingPeriod === "QUARTER") { periodType.value = "QUARTER"; period.value = Math.ceil(Number(todayBusinessDate().slice(5, 7)) / 3); lastPeriodType.value = "QUARTER"; } await load(); });
</script>

<template>
  <div class="page-grid">
    <section class="page-heading"><div><h2>税务台账与申报</h2><p>{{simpleMode ? '简易模式下可从底稿直接登记申报和缴款。' : '从进销项台账生成申报底稿，完成复核、申报登记与税款缴纳追溯。'}}</p></div><div class="toolbar"><el-select v-model="periodType" style="width:110px" @change="changeType"><el-option label="月度" value="MONTH"/><el-option label="季度" value="QUARTER"/><el-option label="年度" value="YEAR"/></el-select><el-input-number v-model="year" :min="2000" :max="9999"/><el-select v-if="periodType !== 'YEAR'" v-model="period" style="width:100px"><el-option v-for="n in periodOptions" :key="n" :label="periodType === 'MONTH' ? `${n}月` : `第${n}季度`" :value="n"/></el-select><el-button type="primary" @click="load">查询</el-button></div></section>
    <el-card shadow="never"><el-tabs v-model="tab" @tab-change="load"><el-tab-pane label="进项税台账" name="input"/><el-tab-pane label="销项税台账" name="output"/><el-tab-pane label="纳税基础表" name="foundation"/><el-tab-pane label="税务申报" name="declarations"/></el-tabs></el-card>
    <template v-if="tab === 'declarations'"><el-card v-if="editor" shadow="never"><div class="toolbar"><el-button type="primary" @click="prepare('VAT')">生成增值税底稿</el-button><el-button @click="prepare('SURCHARGE')">生成附加税底稿</el-button><el-button @click="prepare('CORPORATE_INCOME')">生成所得税底稿</el-button></div></el-card><el-card shadow="never"><el-table v-loading="loading" :data="declarations" stripe><el-table-column label="税种" width="130"><template #default="{row}">{{taxTypeLabel[row.taxType as TaxType]}}</template></el-table-column><el-table-column label="期间"><template #default="{row}">{{String(row.periodStart).slice(0,10)}} 至 {{String(row.periodEnd).slice(0,10)}}</template></el-table-column><el-table-column prop="payableAmount" label="应缴金额" align="right"/><el-table-column label="状态" width="110"><template #default="{row}"><el-tag :type="statusType[row.status]">{{statusLabel[row.status]}}</el-tag></template></el-table-column><el-table-column prop="declarationNo" label="申报编号"/><el-table-column label="操作" width="90"><template #default="{row}"><el-button link type="primary" @click="inspect(row)">查看</el-button></template></el-table-column></el-table></el-card></template>
    <template v-else-if="tab === 'foundation' && summary"><el-alert v-if="summary.estimateBasis === 'UNKNOWN'" type="warning" :closable="false" show-icon title="增值税纳税人类型尚未确认，当前按不抵扣进项测算。请先完善企业税务设置。"/><section class="metric-grid"><div class="metric"><span>预计应缴增值税</span><strong>{{money(Math.max(0, Number(summary.taxPayableBeforeOtherAdjustments)))}}</strong></div><div class="metric"><span>预计留抵税额</span><strong>{{money(Math.max(0, -Number(summary.taxPayableBeforeOtherAdjustments)))}}</strong></div><div class="metric"><span>销项税额</span><strong>{{money(summary.output.tax)}}</strong></div><div class="metric"><span>已确认可抵扣进项</span><strong>{{money(summary.input.deductibleTax)}}</strong></div></section><el-card shadow="never"><el-descriptions :column="3" border><el-descriptions-item label="期间">{{String(summary.startDate).slice(0,10)}} 至 {{String(summary.endDate).slice(0,10)}}</el-descriptions-item><el-descriptions-item label="进项税额">{{money(summary.input.tax)}}</el-descriptions-item><el-descriptions-item label="销项价税合计">{{money(summary.output.includedAmount)}}</el-descriptions-item><el-descriptions-item label="税额差额">{{money(summary.taxPayableBeforeOtherAdjustments)}}</el-descriptions-item><el-descriptions-item label="说明">测算仅按已确认发票生成，申报前需核对留抵、减免及其他申报口径。</el-descriptions-item></el-descriptions></el-card></template>
    <el-card v-if="tab !== 'declarations' && tab !== 'foundation'" shadow="never"><el-table v-loading="loading" :data="pagedRows" stripe><el-table-column prop="issueDate" label="开票日期" width="115"><template #default="{row}">{{String(row.issueDate).slice(0,10)}}</template></el-table-column><el-table-column prop="invoiceNumber" label="发票号码" min-width="170"/><el-table-column prop="sellerName" label="销售方" min-width="180" show-overflow-tooltip/><el-table-column prop="buyerName" label="购买方" min-width="180" show-overflow-tooltip/><el-table-column prop="totalAmountWithoutTax" label="不含税金额" align="right"/><el-table-column prop="totalTaxAmount" label="税额" align="right"/><el-table-column prop="totalTaxIncludedAmount" label="价税合计" align="right"/><el-table-column v-if="tab === 'input'" prop="deductibleTaxAmount" label="可抵扣税额" align="right"/></el-table><PaginationBar v-model:page="page" v-model:page-size="pageSize" :total="total"/></el-card>
    <el-drawer v-model="detailVisible" title="税务申报底稿" size="680px"><template v-if="active"><el-descriptions :column="2" border><el-descriptions-item label="税种">{{taxTypeLabel[active.taxType as TaxType]}}</el-descriptions-item><el-descriptions-item label="状态"><el-tag :type="statusType[active.status]">{{statusLabel[active.status]}}</el-tag></el-descriptions-item><el-descriptions-item label="申报期间">{{String(active.periodStart).slice(0,10)}} 至 {{String(active.periodEnd).slice(0,10)}}</el-descriptions-item><el-descriptions-item label="申报编号">{{active.declarationNo ?? '-'}}</el-descriptions-item><el-descriptions-item label="应缴金额">{{money(active.declaredAmount)}}</el-descriptions-item></el-descriptions><el-alert class="draft-note" type="warning" :closable="false" show-icon title="此底稿用于内部核对，不是税务局官方申报表。请以电子税务局正式表单为准。"/><div v-if="risks.length" class="risk-list"><el-alert v-for="risk in risks" :key="risk.ruleCode" :type="risk.level === 'BLOCK' ? 'error' : risk.level === 'WARN' ? 'warning' : 'info'" :closable="false" show-icon :title="`${risk.ruleName}：${risk.message}`" /></div><el-table :data="active.lines" stripe class="declaration-lines"><el-table-column prop="lineName" label="行次"/><el-table-column label="自动取数" align="right"><template #default="{row}">{{row.lineCode.includes('RATE') || row.lineCode === 'TAX_RATE' ? `${(Number(row.calculated) * 100).toFixed(2)}%` : money(row.calculated)}}</template></el-table-column><el-table-column label="调整" align="right"><template #default="{row}">{{row.lineCode.includes('RATE') || row.lineCode === 'TAX_RATE' ? `${(Number(row.adjustment) * 100).toFixed(2)}%` : money(row.adjustment)}}</template></el-table-column><el-table-column label="申报金额" align="right"><template #default="{row}">{{row.lineCode.includes('RATE') || row.lineCode === 'TAX_RATE' ? `${(Number(row.declared) * 100).toFixed(2)}%` : money(row.declared)}}</template></el-table-column><el-table-column v-if="editor && active.status === 'DRAFT'" label="操作" width="80"><template #default="{row}"><el-button link type="primary" @click="adjust(row)">调整</el-button></template></el-table-column></el-table><div class="drawer-actions"><el-button @click="exportDraft">下载填报底稿</el-button><el-button v-if="manager && !simpleMode && active.status === 'DRAFT'" @click="review">复核</el-button><el-button v-if="manager && ((simpleMode && active.status === 'DRAFT') || active.status === 'REVIEWED')" type="primary" @click="declare">登记申报</el-button><el-button v-if="payer && active.status === 'DECLARED' && Number(active.declaredAmount) > 0" type="primary" @click="openPayDialog">登记缴款</el-button></div><h3>缴款记录</h3><el-table :data="active.payments" size="small"><el-table-column prop="paymentDate" label="日期"><template #default="{row}">{{String(row.paymentDate).slice(0,10)}}</template></el-table-column><el-table-column prop="amount" label="金额"/><el-table-column prop="paymentReference" label="缴款编号"/><el-table-column label="凭证号"><template #default="{row}">{{row.voucher?.voucherNo ?? '-'}}</template></el-table-column><el-table-column v-if="manager" label="操作" width="90"><template #default="{row}"><el-button link type="danger" @click="cancelTaxPayment(row)">撤销缴款</el-button></template></el-table-column></el-table></template></el-drawer>
    <el-dialog v-model="payDialogVisible" title="登记税款缴纳" width="540px">
      <el-alert
        v-if="!availableTaxBankTxs.length && conflictingTaxBankTxs.length"
        type="warning"
        :closable="false"
        show-icon
        style="margin-bottom: 14px"
        :title="`防重记账提醒：检测到等额（¥${money(payForm.amount)}）支出流水已在【银行流水】生成凭证（${conflictingTaxBankTxs.map((tx: any) => tx.voucher?.voucherNo).filter(Boolean).join('、')}）。请确认是否重复入账！`"
      />
      <el-form label-width="115px">
        <el-form-item label="缴款金额" required><el-input v-model="payForm.amount" @change="refreshTaxBankMatches" /></el-form-item>
        <el-form-item label="缴款日期" required><el-date-picker v-model="payForm.paymentDate" type="date" value-format="YYYY-MM-DD" style="width: 100%" /></el-form-item>
        <el-form-item label="付款银行科目" required>
          <el-select v-model="payForm.bankAccountId" filterable style="width: 100%">
            <el-option v-for="acc in bankAccountOptions" :key="acc.id" :label="`${acc.code} ${acc.name}`" :value="acc.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="关联银行流水">
          <el-select v-model="payForm.bankTransactionId" clearable filterable placeholder="可选：选择实际扣税流水" no-data-text="暂无未入账且金额相等的支出流水" style="width: 100%" @change="handleTaxBankTxChange">
            <el-option v-for="tx in availableTaxBankTxs" :key="tx.id" :label="`${String(tx.transactionDate).slice(0, 10)} ${tx.payeeName ?? tx.summary ?? tx.transactionNo} ¥${money(Math.abs(Number(tx.amount)))}`" :value="tx.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="缴款凭证号"><el-input v-model="payForm.paymentReference" placeholder="可选：税票或电子回单号" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="payDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="paying" :disabled="paying" @click="submitPay">确认缴款并记账</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.declaration-lines { margin-top: 18px; }
.draft-note { margin-top: 16px; }
.risk-list { display: grid; gap: 8px; margin-top: 12px; }
.drawer-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
</style>
