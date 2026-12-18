<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useRouter } from "vue-router";
import { useAuthStore } from "../stores/auth";
import { api } from "../utils/api";
import { formatOperationTime, todayBusinessDate } from "../utils/date";
import { exportToCsv } from "../utils/export";

type PostingStatus = "UNPOSTED" | "VOUCHERED";
type ReconciliationStatus = "UNMATCHED" | "PARTIAL" | "MATCHED";

interface AccountOption {
  id: number;
  code: string;
  name: string;
  isLeaf: boolean;
  isEnabled: boolean;
}

const router = useRouter();
const auth = useAuthStore();
const canManageAccounting = computed(() => auth.canManageAccounting);
const rows = ref<any[]>([]);
const total = ref(0);
const loading = ref(false);
const uploading = ref(false);
const fetching = ref(false);
const fetchDialogVisible = ref(false);
const cmbConfigSecretsConfigured = ref(false);
const file = ref<File>();
const page = ref(1);
const pageSize = ref(20);
const accounts = ref<AccountOption[]>([]);
const filters = reactive({
  keyword: "",
  dateRange: [] as string[],
  voucherStatus: "" as PostingStatus | "",
  reconciliationStatus: "" as "UNMATCHED" | "MATCHED" | "",
});
const cmbConfig = reactive({
  apiUrl: "https://cdc.cmbchina.com/cdcserver/api/v2",
  userId: "",
  cardNbr: "",
  beginDate: "",
  endDate: "",
  currencyCode: "",
  privateKey: "",
  bankPublicKey: "",
  symKey: "",
});

const quickVoucherVisible = ref(false);
const quickVoucherSaving = ref(false);
const selectedTransactions = ref<any[]>([]);
const batchVoucherVisible = ref(false);
const batchVoucherSaving = ref(false);
const batchVoucherItems = ref<Array<{
  transactionId: number;
  transactionTime: string;
  counterparty: string;
  amount: string;
  isPositive: boolean;
  bankAccountId: number | "";
  counterAccountId: number | "";
  summary: string;
  ruleMatchedHint: string;
}>>([]);
const quickVoucherForm = reactive({
  transactionId: 0,
  voucherDate: "",
  category: "PAYMENT" as "RECEIPT" | "PAYMENT",
  summary: "",
  bankAccountId: "" as number | "",
  counterAccountId: "" as number | "",
  amount: "0.00",
  ruleMatchedHint: "",
});

const postingLabels: Record<PostingStatus, string> = {
  UNPOSTED: "未入账",
  VOUCHERED: "已入账",
};
const reconciliationLabels: Record<ReconciliationStatus, string> = {
  UNMATCHED: "未对账",
  PARTIAL: "部分匹配",
  MATCHED: "已匹配",
};

function formatMoney(val: unknown) {
  const num = Number(val ?? 0);
  const prefix = num > 0 ? "+" : "";
  return prefix + num.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatBalance(val: unknown) {
  if (val === null || val === undefined || val === "") return "-";
  return Number(val).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function buildQuery() {
  const query = new URLSearchParams({ page: String(page.value), pageSize: String(pageSize.value) });
  if (filters.keyword.trim()) query.set("keyword", filters.keyword.trim());
  if (filters.voucherStatus) query.set("voucherStatus", filters.voucherStatus);
  if (filters.reconciliationStatus) query.set("reconciliationStatus", filters.reconciliationStatus);
  if (filters.dateRange.length === 2) {
    query.set("startTime", new Date(`${filters.dateRange[0]}T00:00:00+08:00`).toISOString());
    query.set("endTime", new Date(`${filters.dateRange[1]}T23:59:59.999+08:00`).toISOString());
  }
  return query.toString();
}

async function load(resetPage = false) {
  if (resetPage) page.value = 1;
  loading.value = true;
  try {
    const data = await api.get<any>(`/bank-transactions?${buildQuery()}`);
    rows.value = data.items;
    total.value = data.total;
  } finally {
    loading.value = false;
  }
}

async function loadAccounts() {
  try {
    const res = await api.get<AccountOption[]>("/accounts?tree=false&isEnabled=true");
    accounts.value = res.filter((a) => a.isLeaf && a.isEnabled);
  } catch {
    ElMessage.warning("加载银行账户列表失败，请刷新重试");
  }
}

function resetFilters() {
  Object.assign(filters, { keyword: "", dateRange: [], voucherStatus: "", reconciliationStatus: "" });
  load(true);
}

function viewVoucher(voucherId: number) {
  router.push({ path: "/vouchers", query: { voucherId: String(voucherId) } });
}

interface BankVoucherRule {
  id: string;
  keyword: string;
  direction: "ANY" | "IN" | "OUT";
  counterAccountId: number;
  summaryTemplate?: string;
  isEnabled: boolean;
}

const STORAGE_KEY_BANK_RULES = "finance_bank_voucher_custom_rules";

// 内置会计智能启发式规则（开箱即用，自动识别）
const BUILTIN_RULES = [
  {
    name: "银行结息 / 利息收入",
    keywords: ["结息", "利息", "利息收入"],
    direction: "IN" as const,
    accountPrefix: "6603",
    nameHints: ["利息"],
    summary: "银行存款利息收入",
  },
  {
    name: "银行手续费 / 服务费 / 年费",
    keywords: ["服务费", "手续费", "工本费", "年费", "短信费", "网银服务", "网上企业银行服务费"],
    direction: "OUT" as const,
    accountPrefix: "6603",
    nameHints: ["手续费", "服务费"],
    summary: "银行网银服务费及手续费",
  },
  {
    name: "企业实名认证 / 打款验证",
    keywords: ["实名认证", "企业实名认证", "认证专用", "验证专用", "打款验证", "小额验证", "认证款"],
    direction: "IN" as const,
    accountPrefix: "6301",
    nameHints: ["其他", "营业外"],
    summary: "企业实名认证收入",
  },
  {
    name: "税款缴纳（增值税/所得税等）",
    keywords: ["税款", "税务", "国家金库", "增值税", "所得税", "印花税", "附加税"],
    direction: "OUT" as const,
    accountPrefix: "2221",
    nameHints: ["应交", "税"],
    summary: "缴纳税款",
  },
  {
    name: "代发工资 / 员工薪酬",
    keywords: ["代发工资", "工资", "薪资", "代发代扣", "员工薪酬"],
    direction: "OUT" as const,
    accountPrefix: "2211",
    nameHints: ["工资", "薪酬"],
    summary: "支付员工工资薪酬",
  },
  {
    name: "社保 / 住房公积金",
    keywords: ["社会保险", "社保", "住房公积金", "公积金"],
    direction: "OUT" as const,
    accountPrefix: "2211",
    nameHints: ["社保", "公积金", "保险"],
    summary: "缴纳员工社保及公积金",
  },
  {
    name: "股东借款 / 资金周转（收款）",
    keywords: ["股东借款", "往来款", "周转金", "垫付款", "借款"],
    direction: "IN" as const,
    accountPrefix: "2241",
    nameHints: ["其他应付款", "借款", "往来"],
    summary: "收到股东借款/周转金",
  },
  {
    name: "偿还股东借款 / 资金退回（付款）",
    keywords: ["还借款", "还股东借款", "还款", "归还借款", "退往来款"],
    direction: "OUT" as const,
    accountPrefix: "2241",
    nameHints: ["其他应付款", "借款", "往来"],
    summary: "偿还股东借款及往来款",
  },
  {
    name: "实收资本 / 股东出资",
    keywords: ["投资款", "注册资本", "增资款", "出资款", "实缴"],
    direction: "IN" as const,
    accountPrefix: "4001",
    nameHints: ["实收资本", "股本"],
    summary: "收到股东注册资本出资款",
  },
  {
    name: "云服务器 / 技术基础设施费",
    keywords: ["阿里云", "腾讯云", "华为云", "火山引擎", "七牛云", "服务器", "域名", "技术服务"],
    direction: "OUT" as const,
    accountPrefix: "6602",
    nameHints: ["技术", "研发", "服务", "办公"],
    summary: "支付云服务器及技术基础设施费",
  },
  {
    name: "办公室房租 / 物业 / 水电费",
    keywords: ["房租", "租金", "物业费", "水电费", "电费", "水费", "燃气", "宽带"],
    direction: "OUT" as const,
    accountPrefix: "6602",
    nameHints: ["房租", "租赁", "物业", "水电", "办公"],
    summary: "支付办公室房租及物业水电费",
  },
  {
    name: "差旅出行 / 交通打车",
    keywords: ["滴滴", "携程", "12306", "高德", "机票", "高铁", "铁路", "加油", "住宿"],
    direction: "OUT" as const,
    accountPrefix: "6602",
    nameHints: ["差旅", "交通", "办公"],
    summary: "支付员工差旅及交通出行费",
  },
  {
    name: "日常办公用品 / 快递物流",
    keywords: ["顺丰", "京东", "得力", "晨光", "文具", "快递", "办公用品"],
    direction: "OUT" as const,
    accountPrefix: "6602",
    nameHints: ["办公", "邮电", "快递"],
    summary: "支付日常办公用品及快递费",
  },
  {
    name: "专业服务 / 财税中介 / 招聘",
    keywords: ["代理记账", "财务咨询", "审计", "律所", "智联", "boss直聘", "前程无忧", "猎聘"],
    direction: "OUT" as const,
    accountPrefix: "6602",
    nameHints: ["中介", "咨询", "服务", "办公"],
    summary: "支付专业机构服务及招聘服务费",
  },
  {
    name: "第三方支付收单结算款",
    keywords: ["财付通", "支付宝", "微信支付", "收单结算", "商户结算"],
    direction: "IN" as const,
    accountPrefix: "1012",
    nameHints: ["其他货币资金", "支付宝", "微信"],
    summary: "收到第三方支付商户结算款",
  },
];

const rulesDialogVisible = ref(false);
const customRules = ref<BankVoucherRule[]>([]);
const editingRule = reactive<{
  id?: string;
  keyword: string;
  direction: "ANY" | "IN" | "OUT";
  counterAccountId: number | "";
  summaryTemplate: string;
}>({
  keyword: "",
  direction: "ANY",
  counterAccountId: "",
  summaryTemplate: "",
});
const isRuleFormEditing = ref(false);

function loadCustomRules() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_BANK_RULES);
    if (raw) {
      customRules.value = JSON.parse(raw);
    }
  } catch (e) {
    console.error("Failed to load bank voucher rules", e);
  }
}

function saveCustomRules() {
  localStorage.setItem(STORAGE_KEY_BANK_RULES, JSON.stringify(customRules.value));
}

function openRulesDialog() {
  resetRuleForm();
  rulesDialogVisible.value = true;
}

function resetRuleForm() {
  editingRule.id = undefined;
  editingRule.keyword = "";
  editingRule.direction = "ANY";
  editingRule.counterAccountId = "";
  editingRule.summaryTemplate = "";
  isRuleFormEditing.value = false;
}

function handleEditRule(rule: BankVoucherRule) {
  editingRule.id = rule.id;
  editingRule.keyword = rule.keyword;
  editingRule.direction = rule.direction;
  editingRule.counterAccountId = rule.counterAccountId;
  editingRule.summaryTemplate = rule.summaryTemplate || "";
  isRuleFormEditing.value = true;
}

function handleDeleteRule(index: number) {
  customRules.value.splice(index, 1);
  saveCustomRules();
  ElMessage.success("规则已删除");
}

function handleSaveRule() {
  if (!editingRule.keyword.trim()) {
    ElMessage.warning("请输入匹配关键字");
    return;
  }
  if (!editingRule.counterAccountId) {
    ElMessage.warning("请选择对应业务科目");
    return;
  }

  if (editingRule.id) {
    const idx = customRules.value.findIndex((r) => r.id === editingRule.id);
    if (idx !== -1) {
      customRules.value[idx] = {
        id: editingRule.id,
        keyword: editingRule.keyword.trim(),
        direction: editingRule.direction,
        counterAccountId: Number(editingRule.counterAccountId),
        summaryTemplate: editingRule.summaryTemplate.trim(),
        isEnabled: true,
      };
    }
  } else {
    customRules.value.unshift({
      id: "rule_" + Date.now(),
      keyword: editingRule.keyword.trim(),
      direction: editingRule.direction,
      counterAccountId: Number(editingRule.counterAccountId),
      summaryTemplate: editingRule.summaryTemplate.trim(),
      isEnabled: true,
    });
  }
  saveCustomRules();
  ElMessage.success("规则已保存");
  resetRuleForm();
}

function getAccountLabel(accountId: number) {
  const acc = accounts.value.find((a) => a.id === accountId);
  return acc ? `${acc.code} ${acc.name}` : `科目ID: ${accountId}`;
}

function findAccountByPrefix(prefix: string, nameHints: string[] = []): AccountOption | undefined {
  const matched = accounts.value.filter((a) => a.code.startsWith(prefix) && a.isLeaf && a.isEnabled);
  if (matched.length === 0) return undefined;
  if (nameHints.length > 0) {
    const specific = matched.find((a) => nameHints.some((hint) => a.name.includes(hint)));
    if (specific) return specific;
  }
  return matched[0];
}

function matchVoucherRule(row: any, isPositive: boolean) {
  const textPool = [
    row.summary || "",
    row.payerName || "",
    row.payeeName || "",
    row.transactionType || "",
  ]
    .join(" ")
    .toLowerCase();

  // 1. 优先匹配用户自定义规则
  for (const rule of customRules.value) {
    if (!rule.isEnabled) continue;
    if (rule.direction === "IN" && !isPositive) continue;
    if (rule.direction === "OUT" && isPositive) continue;

    const kw = rule.keyword.toLowerCase().trim();
    if (kw && textPool.includes(kw)) {
      const acc = accounts.value.find((a) => a.id === rule.counterAccountId && a.isEnabled && a.isLeaf);
      if (acc) {
        return {
          accountId: acc.id,
          summary: rule.summaryTemplate?.trim() || row.summary || (isPositive ? `收到 ${row.payerName || "款项"}` : `支付 ${row.payeeName || "款项"}`),
          source: `自定义规则【${rule.keyword}】`,
        };
      }
    }
  }

  // 2. 匹配内置常用智能规则
  for (const builtin of BUILTIN_RULES) {
    if (builtin.direction === "IN" && !isPositive) continue;
    if (builtin.direction === "OUT" && isPositive) continue;

    const hit = builtin.keywords.some((kw) => textPool.includes(kw.toLowerCase()));
    if (hit) {
      const acc = findAccountByPrefix(builtin.accountPrefix, builtin.nameHints);
      if (acc) {
        return {
          accountId: acc.id,
          summary: builtin.summary,
          source: `系统预设【${builtin.name}】`,
        };
      }
    }
  }

  return null;
}

function openQuickVoucher(row: any) {
  const isPositive = Number(row.amount) >= 0;
  const absAmount = Math.abs(Number(row.amount)).toFixed(2);
  const defaultBank = accounts.value.find((a) => a.code.startsWith("1002") && a.isLeaf) || accounts.value.find((a) => a.code.startsWith("1001") && a.isLeaf);

  const matched = matchVoucherRule(row, isPositive);
  const fallbackCounter = isPositive
    ? accounts.value.find((a) => a.code.startsWith("1122") || a.code.startsWith("6001"))
    : accounts.value.find((a) => a.code.startsWith("6602") || a.code.startsWith("2202"));

  quickVoucherForm.transactionId = row.id;
  quickVoucherForm.voucherDate = row.transactionTime ? row.transactionTime.slice(0, 10) : todayBusinessDate();
  quickVoucherForm.category = isPositive ? "RECEIPT" : "PAYMENT";
  quickVoucherForm.summary = matched?.summary || row.summary || (isPositive ? `收到 ${row.payerName || "银行转入款"}` : `支付 ${row.payeeName || "银行转出款"}`);
  quickVoucherForm.bankAccountId = defaultBank?.id ?? "";
  quickVoucherForm.counterAccountId = matched?.accountId ?? fallbackCounter?.id ?? "";
  quickVoucherForm.amount = absAmount;
  quickVoucherForm.ruleMatchedHint = matched ? matched.source : "";
  quickVoucherVisible.value = true;
}

async function submitQuickVoucher() {
  if (!quickVoucherForm.counterAccountId) {
    ElMessage.warning("请选择对方业务科目");
    return;
  }
  if (!quickVoucherForm.summary.trim()) {
    ElMessage.warning("请输入凭证摘要");
    return;
  }
  quickVoucherSaving.value = true;
  try {
    const res = await api.post<any>(`/bank-transactions/${quickVoucherForm.transactionId}/generate-voucher`, {
      counterAccountId: Number(quickVoucherForm.counterAccountId),
      ...(quickVoucherForm.bankAccountId ? { bankAccountId: Number(quickVoucherForm.bankAccountId) } : {}),
      summary: quickVoucherForm.summary.trim(),
    });
    ElMessage.success(`记账凭证【${res.voucherNo}】已自动生成并入账！`);
    quickVoucherVisible.value = false;
    await load();
  } catch {
    // api client handles error toasts
  } finally {
    quickVoucherSaving.value = false;
  }
}

async function cancelBankVoucher(row: any) {
  let result: { value: string };
  try {
    result = await ElMessageBox.prompt(
      `确认撤销流水关联凭证【${row.voucher?.voucherNo ?? ""}】吗？撤销后将作废该凭证并把本条流水恢复为“未入账”。`,
      "撤销银行流水凭证",
      {
        type: "warning",
        inputPattern: /\S+/,
        inputErrorMessage: "撤销原因不能为空",
        confirmButtonText: "确认撤销",
        cancelButtonText: "取消",
      },
    );
  } catch {
    return;
  }
  await api.post(`/bank-transactions/${row.id}/cancel-voucher`, { reason: result.value.trim() });
  ElMessage.success("银行流水凭证已撤销，流水已恢复为未入账");
  await load();
}

function openBatchVoucherDialog() {
  const unposted = selectedTransactions.value.filter((r) => r.postingStatus === "UNPOSTED");
  if (!unposted.length) {
    ElMessage.warning("请至少勾选一条未入账流水");
    return;
  }
  const defaultBank = accounts.value.find((a) => a.code.startsWith("1002") && a.isLeaf) || accounts.value.find((a) => a.code.startsWith("1001") && a.isLeaf);
  batchVoucherItems.value = unposted.map((row) => {
    const isPositive = Number(row.amount) >= 0;
    const matched = matchVoucherRule(row, isPositive);
    const fallbackCounter = isPositive
      ? accounts.value.find((a) => a.code.startsWith("1122") || a.code.startsWith("6001"))
      : accounts.value.find((a) => a.code.startsWith("6602") || a.code.startsWith("2202"));
    return {
      transactionId: row.id,
      transactionTime: row.transactionTime,
      counterparty: isPositive ? (row.payerName || row.summary || row.transactionNo) : (row.payeeName || row.summary || row.transactionNo),
      amount: formatMoney(row.amount),
      isPositive,
      bankAccountId: defaultBank?.id ?? "",
      counterAccountId: matched?.accountId ?? fallbackCounter?.id ?? "",
      summary: matched?.summary || row.summary || (isPositive ? `收到 ${row.payerName || "银行转入款"}` : `支付 ${row.payeeName || "银行转出款"}`),
      ruleMatchedHint: matched ? matched.source : "默认匹配",
    };
  });
  batchVoucherVisible.value = true;
}

async function submitBatchVouchers() {
  if (batchVoucherSaving.value) return;
  const incomplete = batchVoucherItems.value.find((item) => !item.counterAccountId || !item.summary.trim());
  if (incomplete) {
    ElMessage.warning(`流水「${incomplete.counterparty}」缺少对应业务科目或摘要，请补充完整`);
    return;
  }
  batchVoucherSaving.value = true;
  let successCount = 0;
  const failures: string[] = [];
  try {
    for (const item of batchVoucherItems.value) {
      try {
        await api.post<any>(`/bank-transactions/${item.transactionId}/generate-voucher`, {
          counterAccountId: Number(item.counterAccountId),
          ...(item.bankAccountId ? { bankAccountId: Number(item.bankAccountId) } : {}),
          summary: item.summary.trim(),
        });
        successCount++;
      } catch (err: any) {
        const msg = err?.response?.data?.error?.message ?? err?.message ?? "生成失败";
        failures.push(`${item.counterparty}：${msg}`);
      }
    }
    if (failures.length) {
      ElMessage.warning(`成功生成 ${successCount} 笔凭证，失败 ${failures.length} 笔（${failures[0]}）`);
    } else {
      ElMessage.success(`已成功批量生成并入账 ${successCount} 笔凭证`);
    }
    batchVoucherVisible.value = false;
    selectedTransactions.value = [];
    await load();
  } finally {
    batchVoucherSaving.value = false;
  }
}

// 出纳日记账
const activeViewTab = ref<"transactions" | "journal">("transactions");
const journalLoading = ref(false);
const journalAccountCode = ref("1002");
const journalDateRange = ref<string[]>([
  new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10),
  todayBusinessDate(),
]);
const journalData = ref<any>({
  accounts: [],
  openingBalance: "0.00",
  totalDebit: "0.00",
  totalCredit: "0.00",
  closingBalance: "0.00",
  entries: [],
});

async function loadCashierJournal() {
  journalLoading.value = true;
  try {
    const [start, end] = journalDateRange.value;
    const res = await api.get<any>(
      `/vouchers/cashier-journal?accountCode=${journalAccountCode.value}&startDate=${start}&endDate=${end}`
    );
    journalData.value = res;
  } catch {
    // api client handles error toasts
  } finally {
    journalLoading.value = false;
  }
}

function exportCashierJournal() {
  if (!journalData.value.entries?.length) {
    ElMessage.warning("暂无可导出的出纳日记账数据");
    return;
  }
  const headers = ["日期", "凭证号", "会计科目", "摘要", "借方(存入)", "贷方(支取)", "方向", "结存余额", "出纳签字状态"];
  const exportRows = journalData.value.entries.map((e: any) => [
    e.date,
    e.voucherNo,
    `${e.accountCode} ${e.accountName}`,
    e.summary,
    e.debitAmount,
    e.creditAmount,
    e.direction === "DEBIT" ? "借" : e.direction === "CREDIT" ? "贷" : "平",
    e.balance,
    e.isSigned ? "已签字" : "未签字",
  ]);
  exportToCsv(`出纳日记账_${journalAccountCode.value}_${journalDateRange.value[0]}至${journalDateRange.value[1]}`, headers, exportRows);
  ElMessage.success("出纳日记账已导出");
}

function exportTransactions() {
  if (!rows.value.length) {
    ElMessage.warning("当前没有可导出的流水数据");
    return;
  }
  const headers = ["交易时间", "流水号", "付方", "收方", "摘要", "金额", "余额", "入账状态", "关联凭证", "对账状态"];
  const exportRows = rows.value.map((r) => [
    formatOperationTime(r.transactionTime),
    r.transactionNo,
    r.payerName ?? "",
    r.payeeName ?? "",
    r.summary ?? "",
    r.amount,
    r.balance ?? "",
    postingLabels[r.postingStatus as PostingStatus] ?? r.postingStatus,
    r.voucher?.voucherNo ?? "",
    reconciliationLabels[r.reconciliationStatus as ReconciliationStatus] ?? r.reconciliationStatus,
  ]);
  exportToCsv(`银行流水_${todayBusinessDate()}`, headers, exportRows);
  ElMessage.success(`已导出 ${rows.value.length} 条银行流水数据`);
}

async function upload() {
  if (!file.value) return;
  uploading.value = true;
  try {
    const result = await api.upload<any>("/bank-transactions/import", file.value);
    const summary = `导入完成：成功 ${result.successCount} 条，跳过 ${result.skippedCount} 条，失败 ${result.failedCount} 条`;
    if (result.failedCount) {
      ElMessage.warning(`${summary}${result.errors?.[0]?.message ? `；首条错误：${result.errors[0].message}` : ""}`);
    } else {
      ElMessage.success(summary);
    }
    file.value = undefined;
    await load(true);
    if (result.periodWarnings?.length) {
      await ElMessageBox.alert(
        `共有 ${result.periodWarnings.length} 条流水属于已关账期间。可反关账后记入原期间，或在生成凭证时选择当前开放期间。`,
        "已关账期间",
      );
    }
  } finally {
    uploading.value = false;
  }
}

async function fetchFromBank() {
  if (cmbConfig.privateKey && cmbConfig.bankPublicKey && cmbConfig.symKey) await saveCmbConfig(false);
  fetching.value = true;
  try {
    const payload: Record<string, string> = {
      apiUrl: cmbConfig.apiUrl,
      userId: cmbConfig.userId,
      cardNbr: cmbConfig.cardNbr,
      beginDate: cmbConfig.beginDate,
      endDate: cmbConfig.endDate,
      currencyCode: cmbConfig.currencyCode,
    };
    if (cmbConfig.privateKey) payload.privateKey = cmbConfig.privateKey;
    if (cmbConfig.bankPublicKey) payload.bankPublicKey = cmbConfig.bankPublicKey;
    if (cmbConfig.symKey) payload.symKey = cmbConfig.symKey;
    const result = await api.post<any>("/bank-transactions/fetch", payload);
    const summary = `获取完成：成功 ${result.successCount} 条，跳过 ${result.skippedCount} 条，失败 ${result.failedCount} 条`;
    result.failedCount ? ElMessage.warning(summary) : ElMessage.success(summary);
    await load(true);
    fetchDialogVisible.value = false;
    if (result.periodWarnings?.length) {
      await ElMessageBox.alert(`共有 ${result.periodWarnings.length} 条流水属于已关账期间。`, "已关账期间");
    }
  } finally {
    fetching.value = false;
  }
}

async function saveCmbConfig(showMessage = true) {
  if (!cmbConfig.privateKey || !cmbConfig.bankPublicKey || !cmbConfig.symKey) {
    ElMessage.warning("请完整填写招商银行接口密钥");
    return;
  }
  await api.put("/bank-transactions/fetch-config", {
    apiUrl: cmbConfig.apiUrl,
    userId: cmbConfig.userId,
    cardNbr: cmbConfig.cardNbr,
    beginDate: cmbConfig.beginDate,
    endDate: cmbConfig.endDate,
    currencyCode: cmbConfig.currencyCode,
    privateKey: cmbConfig.privateKey,
    bankPublicKey: cmbConfig.bankPublicKey,
    symKey: cmbConfig.symKey,
  });
  cmbConfigSecretsConfigured.value = true;
  if (showMessage) ElMessage.success("配置已保存");
}

async function restoreCmbConfig() {
  try {
    const saved = await api.get<(Pick<typeof cmbConfig, "apiUrl" | "userId" | "cardNbr" | "beginDate" | "endDate" | "currencyCode"> & { hasPrivateKey: boolean; hasBankPublicKey: boolean; hasSymKey: boolean }) | null>("/bank-transactions/fetch-config");
    if (saved) {
      Object.assign(cmbConfig, {
        apiUrl: saved.apiUrl,
        userId: saved.userId,
        cardNbr: saved.cardNbr,
        beginDate: saved.beginDate,
        endDate: saved.endDate,
        currencyCode: saved.currencyCode,
      });
      cmbConfigSecretsConfigured.value = saved.hasPrivateKey && saved.hasBankPublicKey && saved.hasSymKey;
    }
    localStorage.removeItem("finance_cmb_bank_fetch_config");
  } catch { /* The error is already presented by the API client. */ }
}

onMounted(() => {
  void restoreCmbConfig();
  void load();
  void loadAccounts();
  loadCustomRules();
});
</script>

<template>
  <div class="page-grid">
    <section class="page-heading">
      <div><h2>资金与银行</h2><p>支持招商银行网银直联与表格流水导入、认领生单，以及按科目日清月结的出纳日记账。</p></div>
      <div class="toolbar">
        <el-radio-group v-model="activeViewTab" size="default" style="margin-right: 12px;" @change="(v: any) => { if (v === 'journal') loadCashierJournal(); }">
          <el-radio-button label="transactions">银行流水管理</el-radio-button>
          <el-radio-button label="journal">出纳日记账</el-radio-button>
        </el-radio-group>
        <template v-if="activeViewTab === 'transactions'">
          <el-button
            v-if="selectedTransactions.length"
            type="success"
            @click="openBatchVoucherDialog"
          >
            批量智能生单 ({{ selectedTransactions.length }})
          </el-button>
          <el-button @click="exportTransactions">导出 Excel</el-button>
          <el-button @click="openRulesDialog">智能记账规则</el-button>
          <el-button type="primary" plain @click="fetchDialogVisible = true">招商银行接口拉取</el-button>
          <el-upload
            :auto-upload="false"
            :show-file-list="false"
            accept=".xlsx,.csv"
            :on-change="(selected: any) => file = selected.raw"
          ><el-button>{{ file?.name ?? "选择文件" }}</el-button></el-upload>
          <el-button type="primary" :loading="uploading" :disabled="!file" @click="upload">导入流水</el-button>
        </template>
        <template v-else>
          <el-button @click="exportCashierJournal">导出日记账</el-button>
          <el-button type="primary" :loading="journalLoading" @click="loadCashierJournal">刷新</el-button>
        </template>
      </div>
    </section>

    <el-dialog v-model="fetchDialogVisible" class="cmb-dialog" title="招商银行接口拉取" width="min(760px, calc(100% - 24px))" top="6vh">
      <div class="card-title"><div><h3>招商银行接口拉取</h3><p>填写接口配置后，系统会自动完成分页续传并导入流水。</p></div><el-tag type="success">trsQryByBreakPoint</el-tag></div>
      <el-form class="cmb-form" label-position="top">
        <el-form-item label="接口地址" required><el-input v-model="cmbConfig.apiUrl" placeholder="https://..." /></el-form-item>
        <el-form-item label="用户 ID" required><el-input v-model="cmbConfig.userId" placeholder="userid" /></el-form-item>
        <el-form-item label="户口号" required><el-input v-model="cmbConfig.cardNbr" placeholder="cardNbr" /></el-form-item>
        <el-form-item label="开始日期" required><el-date-picker v-model="cmbConfig.beginDate" type="date" value-format="YYYY-MM-DD" /></el-form-item>
        <el-form-item label="结束日期" required><el-date-picker v-model="cmbConfig.endDate" type="date" value-format="YYYY-MM-DD" /></el-form-item>
        <el-form-item label="币种"><el-input v-model="cmbConfig.currencyCode" maxlength="2" placeholder="可选" /></el-form-item>
        <el-form-item label="客户私钥" required><el-input v-model="cmbConfig.privateKey" type="password" show-password placeholder="Base64 私钥" /></el-form-item>
        <el-form-item label="招商银行公钥" required><el-input v-model="cmbConfig.bankPublicKey" type="password" show-password placeholder="Base64 公钥" /></el-form-item>
        <el-form-item label="对称密钥" required><el-input v-model="cmbConfig.symKey" type="password" show-password maxlength="16" placeholder="16 位密钥" /></el-form-item>
        <p class="cmb-help">密钥加密保存至当前登录账号，换设备或浏览器登录后会自动恢复。</p>
      </el-form>
      <template #footer><el-button @click="fetchDialogVisible = false">取消</el-button><el-button @click="saveCmbConfig">保存配置</el-button><el-button type="primary" :loading="fetching" :disabled="!cmbConfig.apiUrl || !cmbConfig.userId || !cmbConfig.cardNbr || !cmbConfig.beginDate || !cmbConfig.endDate || (!cmbConfigSecretsConfigured && (!cmbConfig.privateKey || !cmbConfig.bankPublicKey || !cmbConfig.symKey))" @click="fetchFromBank">一键获取流水</el-button></template>
    </el-dialog>

    <template v-if="activeViewTab === 'transactions'">
      <el-card shadow="never">
        <div class="filter-row">
          <el-input
            v-model="filters.keyword"
            clearable
            placeholder="流水号、对方名称或摘要"
            style="width: 230px"
            @keyup.enter="load(true)"
          />
          <el-date-picker
            v-model="filters.dateRange"
            type="daterange"
            single-panel
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            style="width: 240px"
          />
          <el-select v-model="filters.voucherStatus" clearable placeholder="全部入账状态" style="width: 140px">
            <el-option label="未入账" value="UNPOSTED"/>
            <el-option label="已入账" value="VOUCHERED"/>
          </el-select>
          <el-select v-model="filters.reconciliationStatus" clearable placeholder="全部对账状态" style="width: 140px">
            <el-option label="未对账" value="UNMATCHED"/>
            <el-option label="已有匹配" value="MATCHED"/>
          </el-select>
          <el-button type="primary" @click="load(true)">查询</el-button>
          <el-button @click="resetFilters">重置</el-button>
        </div>
      </el-card>

      <el-card shadow="never">
        <el-table table-layout="auto" v-loading="loading" :data="rows" stripe @selection-change="selectedTransactions = $event">
          <el-table-column type="selection" width="46" :selectable="(row: any) => row.postingStatus === 'UNPOSTED'" />
          <el-table-column label="交易时间" min-width="160"><template #default="{ row }">{{ formatOperationTime(row.transactionTime) }}</template></el-table-column>
          <el-table-column prop="transactionNo" label="流水号" min-width="170" show-overflow-tooltip/>
          <el-table-column prop="payerName" label="付方" min-width="150" show-overflow-tooltip/>
          <el-table-column prop="payeeName" label="收方" min-width="150" show-overflow-tooltip/>
          <el-table-column prop="summary" label="摘要" min-width="160" show-overflow-tooltip/>
          <el-table-column label="金额" align="right" width="130">
            <template #default="{ row }">
              <span :class="Number(row.amount) >= 0 ? 'amount-in' : 'amount-out'">
                {{ formatMoney(row.amount) }}
              </span>
            </template>
          </el-table-column>
          <el-table-column label="余额" align="right" width="130">
            <template #default="{ row }">{{ formatBalance(row.balance) }}</template>
          </el-table-column>
          <el-table-column label="入账" min-width="200">
            <template #default="{ row }">
              <div class="posting-cell">
                <el-tag size="small" :type="row.postingStatus === 'VOUCHERED' ? 'success' : 'info'">{{ postingLabels[row.postingStatus as PostingStatus] }}</el-tag>
                <template v-if="row.voucher">
                  <el-button link type="primary" size="small" @click="viewVoucher(row.voucher.id)">
                    {{ row.voucher.voucherNo }}
                  </el-button>
                  <el-button
                    v-if="canManageAccounting && row.voucher.sourceType === 'BANK_TRANSACTION'"
                    link
                    type="danger"
                    size="small"
                    @click="cancelBankVoucher(row)"
                  >
                    撤销凭证
                  </el-button>
                </template>
                <el-button v-else-if="row.postingStatus === 'UNPOSTED'" link type="primary" size="small" @click="openQuickVoucher(row)">
                  + 认领生单
                </el-button>
              </div>
            </template>
          </el-table-column>
          <el-table-column label="对账" width="110">
            <template #default="{ row }">
              <el-tag :type="row.reconciliationStatus === 'MATCHED' ? 'success' : row.reconciliationStatus === 'PARTIAL' ? 'warning' : 'info'">
                {{ reconciliationLabels[row.reconciliationStatus as ReconciliationStatus] }}
              </el-tag>
            </template>
          </el-table-column>
        </el-table>
        <PaginationBar v-model:page="page" v-model:page-size="pageSize" :total="total" @change="load()"/>
      </el-card>
    </template>

    <!-- 出纳日记账面板 -->
    <template v-else>
      <el-card shadow="never" style="margin-bottom: 16px;">
        <div class="filter-row">
          <el-select v-model="journalAccountCode" placeholder="选择出纳科目" style="width: 220px" @change="loadCashierJournal">
            <el-option label="1001 库存现金" value="1001" />
            <el-option label="1002 银行存款 (全部)" value="1002" />
            <el-option v-for="a in accounts.filter(acc => acc.code.startsWith('1001') || acc.code.startsWith('1002'))" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.code" />
          </el-select>
          <el-date-picker
            v-model="journalDateRange"
            type="daterange"
            single-panel
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            style="width: 240px"
            @change="loadCashierJournal"
          />
          <el-button type="primary" :loading="journalLoading" @click="loadCashierJournal">查询</el-button>
        </div>
      </el-card>

      <section class="summary-grid" style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 16px; margin-bottom: 16px;">
        <el-card shadow="never">
          <div style="font-size: 13px; color: #909399;">期初余额</div>
          <div style="font-size: 20px; font-weight: bold; margin-top: 6px;">¥{{ journalData.openingBalance }}</div>
        </el-card>
        <el-card shadow="never">
          <div style="font-size: 13px; color: #67c23a;">本期存入 (借方合计)</div>
          <div style="font-size: 20px; font-weight: bold; color: #67c23a; margin-top: 6px;">+¥{{ journalData.totalDebit }}</div>
        </el-card>
        <el-card shadow="never">
          <div style="font-size: 13px; color: #f56c6c;">本期支取 (贷方合计)</div>
          <div style="font-size: 20px; font-weight: bold; color: #f56c6c; margin-top: 6px;">-¥{{ journalData.totalCredit }}</div>
        </el-card>
        <el-card shadow="never">
          <div style="font-size: 13px; color: #409eff;">期末结存余额</div>
          <div style="font-size: 20px; font-weight: bold; color: #409eff; margin-top: 6px;">¥{{ journalData.closingBalance }}</div>
        </el-card>
      </section>

      <el-card shadow="never">
        <el-table table-layout="auto" v-loading="journalLoading" :data="journalData.entries || []" stripe border>
          <el-table-column prop="date" label="发生日期" width="110" />
          <el-table-column prop="voucherNo" label="记账凭证号" width="140">
            <template #default="{ row }">
              <el-button link type="primary" @click="router.push({ path: '/vouchers', query: { keyword: row.voucherNo } })">
                {{ row.voucherNo }}
              </el-button>
            </template>
          </el-table-column>
          <el-table-column label="资金科目" width="150" show-overflow-tooltip>
            <template #default="{ row }">{{ row.accountCode }} {{ row.accountName }}</template>
          </el-table-column>
          <el-table-column prop="summary" label="业务摘要" min-width="180" show-overflow-tooltip />
          <el-table-column prop="debitAmount" label="借方金额(存入)" align="right" width="130">
            <template #default="{ row }">
              <span v-if="Number(row.debitAmount) !== 0" style="color: #67c23a; font-weight: 500;">
                +{{ Number(row.debitAmount).toFixed(2) }}
              </span>
            </template>
          </el-table-column>
          <el-table-column prop="creditAmount" label="贷方金额(支取)" align="right" width="130">
            <template #default="{ row }">
              <span v-if="Number(row.creditAmount) !== 0" style="color: #f56c6c; font-weight: 500;">
                -{{ Number(row.creditAmount).toFixed(2) }}
              </span>
            </template>
          </el-table-column>
          <el-table-column label="方向" width="60" align="center">
            <template #default="{ row }">
              <el-tag :type="row.direction === 'DEBIT' ? 'success' : row.direction === 'CREDIT' ? 'warning' : 'info'" size="small">
                {{ row.direction === 'DEBIT' ? '借' : row.direction === 'CREDIT' ? '贷' : '平' }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="balance" label="结存余额" align="right" width="130">
            <template #default="{ row }"><b>¥{{ Number(row.balance).toFixed(2) }}</b></template>
          </el-table-column>
          <el-table-column label="出纳签字" width="95" align="center">
            <template #default="{ row }">
              <el-tag :type="row.isSigned ? 'success' : 'info'" size="small">
                {{ row.isSigned ? '已签字' : '待签字' }}
              </el-tag>
            </template>
          </el-table-column>
        </el-table>
      </el-card>
    </template>

    <!-- 一键生成凭证对话框 -->
    <el-dialog v-model="quickVoucherVisible" title="基于银行流水生成凭证" width="560px" destroy-on-close>
      <el-alert
        type="info"
        :closable="false"
        show-icon
        style="margin-bottom: 12px"
        title="提示：若该笔款项已在【费用报销 / 工资管理 / 税务申报】登记单据，请直接去对应模块付款并绑定本流水，避免重复生单。"
      />
      <div v-if="quickVoucherForm.ruleMatchedHint" style="margin-bottom: 14px;">
        <el-alert
          :title="`已根据 ${quickVoucherForm.ruleMatchedHint} 自动匹配科目与摘要`"
          type="success"
          :closable="false"
          show-icon
        />
      </div>
      <el-form label-width="110px">
        <el-form-item label="凭证日期" required>
          <el-date-picker v-model="quickVoucherForm.voucherDate" type="date" value-format="YYYY-MM-DD" style="width: 100%" />
        </el-form-item>
        <el-form-item label="凭证类别" required>
          <el-select v-model="quickVoucherForm.category" style="width: 100%">
            <el-option label="收款凭证" value="RECEIPT" />
            <el-option label="付款凭证" value="PAYMENT" />
          </el-select>
        </el-form-item>
        <el-form-item label="凭证摘要" required>
          <el-input v-model="quickVoucherForm.summary" placeholder="凭证主摘要" />
        </el-form-item>
        <el-form-item label="银行科目" required>
          <el-select v-model="quickVoucherForm.bankAccountId" filterable placeholder="选择银行科目" style="width: 100%">
            <el-option
              v-for="acc in accounts.filter(a => a.code.startsWith('1001') || a.code.startsWith('1002'))"
              :key="acc.id"
              :label="`${acc.code} ${acc.name}`"
              :value="acc.id"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="对应业务科目" required>
          <el-select v-model="quickVoucherForm.counterAccountId" filterable placeholder="选择对方业务科目" style="width: 100%">
            <el-option
              v-for="acc in accounts"
              :key="acc.id"
              :label="`${acc.code} ${acc.name}`"
              :value="acc.id"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="发生金额">
          <el-input v-model="quickVoucherForm.amount" disabled>
            <template #prefix>¥</template>
          </el-input>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="quickVoucherVisible = false">取消</el-button>
        <el-button type="primary" :loading="quickVoucherSaving" @click="submitQuickVoucher">确认生成并入账</el-button>
      </template>
    </el-dialog>

    <!-- 批量智能认领生单对话框 -->
    <el-dialog v-model="batchVoucherVisible" title="批量智能认领生成记账凭证" width="min(960px, calc(100% - 24px))" destroy-on-close>
      <el-alert
        type="info"
        :closable="false"
        show-icon
        style="margin-bottom: 14px"
        title="系统已根据内置及自定义规则自动预匹配对应业务科目和摘要，您可在下方表格直接微调后一键批量生单入账。"
      />
      <el-table :data="batchVoucherItems" border stripe max-height="420" table-layout="auto">
        <el-table-column label="交易时间" width="115">
          <template #default="{ row }">{{ formatOperationTime(row.transactionTime).slice(0, 10) }}</template>
        </el-table-column>
        <el-table-column prop="counterparty" label="对方/原摘要" min-width="150" show-overflow-tooltip />
        <el-table-column label="金额" width="110" align="right">
          <template #default="{ row }">
            <span :class="row.isPositive ? 'amount-in' : 'amount-out'">{{ row.amount }}</span>
          </template>
        </el-table-column>
        <el-table-column label="匹配规则" width="145" show-overflow-tooltip>
          <template #default="{ row }">
            <el-tag size="small" :type="row.ruleMatchedHint === '默认匹配' ? 'info' : 'success'">{{ row.ruleMatchedHint }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="银行科目" min-width="165">
          <template #default="{ row }">
            <el-select v-model="row.bankAccountId" size="small" filterable style="width: 100%">
              <el-option
                v-for="acc in accounts.filter(a => a.code.startsWith('1001') || a.code.startsWith('1002'))"
                :key="acc.id"
                :label="`${acc.code} ${acc.name}`"
                :value="acc.id"
              />
            </el-select>
          </template>
        </el-table-column>
        <el-table-column label="对应业务科目" min-width="190">
          <template #default="{ row }">
            <el-select v-model="row.counterAccountId" size="small" filterable style="width: 100%">
              <el-option v-for="acc in accounts" :key="acc.id" :label="`${acc.code} ${acc.name}`" :value="acc.id" />
            </el-select>
          </template>
        </el-table-column>
        <el-table-column label="凭证摘要" min-width="180">
          <template #default="{ row }">
            <el-input v-model="row.summary" size="small" />
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="batchVoucherVisible = false">取消</el-button>
        <el-button type="primary" :loading="batchVoucherSaving" :disabled="batchVoucherSaving" @click="submitBatchVouchers">
          确认批量生成并入账 ({{ batchVoucherItems.length }} 笔)
        </el-button>
      </template>
    </el-dialog>

    <!-- 智能记账规则管理对话框 -->
    <el-dialog v-model="rulesDialogVisible" title="银行流水智能记账规则" width="min(820px, 95vw)" top="8vh">
      <div style="margin-bottom: 16px;">
        <p style="margin: 0 0 16px; color: #64748b; font-size: 13px;">
          设置关键字与会计科目的映射规则。认领银行流水生成凭证时，系统将自动匹配科目并智能补全摘要，无需重复手工选择。
        </p>

        <el-tabs type="border-card">
          <el-tab-pane label="自定义规则（优先匹配）">
            <!-- 编辑 / 添加规则表单 -->
            <el-card shadow="never" style="background-color: #f8fafc; margin-bottom: 16px;">
              <template #header>
                <div style="display: flex; justify-content: space-between; align-items: center;">
                  <span style="font-weight: 600; font-size: 14px;">{{ isRuleFormEditing ? '编辑自定义规则' : '新增自定义规则' }}</span>
                  <el-button v-if="isRuleFormEditing" size="small" @click="resetRuleForm">取消编辑</el-button>
                </div>
              </template>
              <el-form label-width="95px" size="default">
                <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 0 16px;">
                  <el-form-item label="匹配关键字" required>
                    <el-input v-model="editingRule.keyword" placeholder="例如：阿里云 / 房租 / 微信支付" />
                  </el-form-item>
                  <el-form-item label="收付方向" required>
                    <el-select v-model="editingRule.direction" style="width: 100%">
                      <el-option label="不限方向" value="ANY" />
                      <el-option label="仅收款 (+)" value="IN" />
                      <el-option label="仅付款 (-)" value="OUT" />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="对应业务科目" required>
                    <el-select v-model="editingRule.counterAccountId" filterable placeholder="选择末级科目" style="width: 100%">
                      <el-option
                        v-for="acc in accounts"
                        :key="acc.id"
                        :label="`${acc.code} ${acc.name}`"
                        :value="acc.id"
                      />
                    </el-select>
                  </el-form-item>
                  <el-form-item label="默认凭证摘要">
                    <el-input v-model="editingRule.summaryTemplate" placeholder="留空则沿用原始流水摘要" />
                  </el-form-item>
                </div>
                <div style="text-align: right; margin-top: 6px;">
                  <el-button type="primary" @click="handleSaveRule">
                    {{ isRuleFormEditing ? '更新规则' : '保存此规则' }}
                  </el-button>
                </div>
              </el-form>
            </el-card>

            <!-- 自定义规则列表 -->
            <el-table :data="customRules" border size="small" empty-text="暂无自定义规则，可在上方添加常用商户或交易关键字">
              <el-table-column prop="keyword" label="关键字" min-width="120">
                <template #default="{ row }">
                  <el-tag size="small">{{ row.keyword }}</el-tag>
                </template>
              </el-table-column>
              <el-table-column label="方向" width="90" align="center">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.direction === 'IN' ? 'success' : row.direction === 'OUT' ? 'danger' : 'info'">
                    {{ row.direction === 'IN' ? '仅收款' : row.direction === 'OUT' ? '仅付款' : '不限' }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="对应业务科目" min-width="180">
                <template #default="{ row }">
                  {{ getAccountLabel(row.counterAccountId) }}
                </template>
              </el-table-column>
              <el-table-column prop="summaryTemplate" label="默认摘要" min-width="140">
                <template #default="{ row }">
                  {{ row.summaryTemplate || '（沿用原始流水摘要）' }}
                </template>
              </el-table-column>
              <el-table-column label="操作" width="120" align="center">
                <template #default="{ row, $index }">
                  <el-button link type="primary" size="small" @click="handleEditRule(row)">编辑</el-button>
                  <el-button link type="danger" size="small" @click="handleDeleteRule($index)">删除</el-button>
                </template>
              </el-table-column>
            </el-table>
          </el-tab-pane>

          <el-tab-pane label="系统预设规则（已自动生效）">
            <p style="margin: 8px 0 12px; color: #64748b; font-size: 13px;">
              以下为内置常见业务规则。流水匹配到关键字时，系统将自动匹配对应末级科目并自动优化摘要：
            </p>
            <el-table :data="BUILTIN_RULES" border size="small">
              <el-table-column prop="name" label="业务类型" width="170" />
              <el-table-column label="匹配关键字" min-width="200">
                <template #default="{ row }">
                  <el-tag v-for="kw in row.keywords" :key="kw" size="small" type="info" style="margin-right: 4px; margin-bottom: 2px;">
                    {{ kw }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="方向" width="80" align="center">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.direction === 'IN' ? 'success' : 'danger'">
                    {{ row.direction === 'IN' ? '收款' : '付款' }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="智能对应科目" width="150">
                <template #default="{ row }">
                  <el-tag size="small" type="success">{{ row.accountPrefix }}* 科目</el-tag>
                </template>
              </el-table-column>
              <el-table-column prop="summary" label="推荐默认摘要" min-width="160" />
            </el-table>
          </el-tab-pane>
        </el-tabs>
      </div>
      <template #footer>
        <el-button type="primary" @click="rulesDialogVisible = false">完成</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.filter-row { margin-bottom: 0; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.card-title { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 16px; }
.card-title h3 { margin: 0 0 4px; font-size: 16px; }
.card-title p { margin: 0; color: #667085; font-size: 13px; }
.cmb-form { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0 14px; }
.cmb-form .el-form-item { min-width: 0; }
.cmb-form :deep(.el-form-item__content),
.cmb-form :deep(.el-input),
.cmb-form :deep(.el-select),
.cmb-form :deep(.el-date-editor),
.cmb-form :deep(.el-date-editor.el-input),
.cmb-form :deep(.el-date-editor.el-input__wrapper) { width: 100% !important; min-width: 0; }
.cmb-form .el-form-item { margin-bottom: 12px; }
.cmb-action { align-self: end; }
@media (max-width: 1000px) { .cmb-form { grid-template-columns: repeat(2, minmax(150px, 1fr)); } }
@media (max-width: 600px) {
  .cmb-form { grid-template-columns: 1fr; }
  :deep(.cmb-dialog) { margin: 12px auto; }
  :deep(.cmb-dialog .el-dialog__header),
  :deep(.cmb-dialog .el-dialog__body),
  :deep(.cmb-dialog .el-dialog__footer) { padding-left: 16px; padding-right: 16px; }
  :deep(.cmb-dialog .el-dialog__footer) { display: flex; flex-wrap: wrap; gap: 8px; }
  :deep(.cmb-dialog .el-dialog__footer .el-button) { flex: 1 1 100%; margin: 0; }
}
.posting-cell { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px 6px; white-space: nowrap; }
.posting-cell :deep(.el-button + .el-button) { margin-left: 0; }
.amount-in { color: #16a34a; font-weight: 600; }
.amount-out { color: #dc2626; font-weight: 600; }
.cmb-help { grid-column: 1 / -1; margin: 0 0 8px; color: #667085; font-size: 12px; }
</style>
