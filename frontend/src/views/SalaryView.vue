<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { api } from "../utils/api";
import { useClientPagination } from "../composables/useClientPagination";
import { todayBusinessDate } from "../utils/date";
const EMPLOYEE_STATUS = { ACTIVE: 0, INACTIVE: 1 } as const;
const employeeStatusLabels: Record<number, string> = {
  0: "\u5728\u804c",
  1: "\u505c\u7528",
};
const periods = ref<any[]>([]),
  employees = ref<any[]>([]),
  items = ref<any[]>([]),
  salaries = ref<any[]>([]),
  accounts = ref<any[]>([]),
  summary = ref<any>({}),
  periodId = ref<number | "">(""),
  loading = ref(false),
  generating = ref(false),
  paying = ref(false),
  payDialog = ref(false),
  employeeDialog = ref(false),
  itemDialog = ref(false),
  employeeId = ref<number | "">(""),
  itemId = ref<number | "">("");
const paymentStatus = ref<{ hasPaid: boolean; voucher: any | null } | null>(null);
const availableSalaryBankTxs = ref<any[]>([]);
const conflictingSalaryBankTxs = ref<any[]>([]);
const payForm = ref({
  payableAccountId: "" as number | "",
  bankAccountId: "" as number | "",
  taxPayableAccountId: "" as number | "",
  paymentDate: todayBusinessDate(),
  bankTransactionId: "" as number | "",
});
const salaryExpenseOptions = computed(() => {
  const preferred = accounts.value.filter((a: any) => a.code.startsWith("6602") || a.code.startsWith("6601") || a.code.startsWith("5001"));
  const others = accounts.value.filter((a: any) => !a.code.startsWith("6602") && !a.code.startsWith("6601") && !a.code.startsWith("5001"));
  return [...preferred, ...others];
});
const salaryPayableOptions = computed(() => {
  const preferred = accounts.value.filter((a: any) => a.code.startsWith("2211"));
  const others = accounts.value.filter((a: any) => !a.code.startsWith("2211"));
  return [...preferred, ...others];
});
const salaryBankAccountOptions = computed(() => {
  if (payForm.value.bankTransactionId) {
    return accounts.value.filter((acc: any) => acc.code.startsWith("1002"));
  }
  return accounts.value.filter((acc: any) => acc.code.startsWith("1001") || acc.code.startsWith("1002") || acc.code.startsWith("1012"));
});
const {
  page,
  pageSize,
  total,
  pagedRows: pagedSalaries,
  resetPage,
} = useClientPagination(salaries);
const employee = ref<any>({
    employeeNo: "",
    name: "",
    baseSalary: "0",
    socialInsurance: "0",
    housingFund: "0",
    status: EMPLOYEE_STATUS.ACTIVE,
  }),
  item = ref<any>({
    code: "",
    name: "",
    category: "BONUS",
    defaultAmount: "0",
    enabled: true,
  }),
  accountForm = ref({
    expenseAccountId: "" as number | "",
    payableAccountId: "" as number | "",
  });
async function load() {
  if (!periodId.value) return;
  loading.value = true;
  try {
    [salaries.value, summary.value, paymentStatus.value] = await Promise.all([
      api.get<any[]>("/salaries/" + periodId.value),
      api.get("/salaries/" + periodId.value + "/summary"),
      api.get<{ hasPaid: boolean; voucher: any | null }>(`/salaries/${periodId.value}/payment-status`).catch(() => null),
    ]);
  } finally {
    loading.value = false;
  }
}
async function support() {
  loading.value = true;
  try {
    const [periodList, empList, itemList, rawAccounts] =
      await Promise.all([
        api.get<any[]>("/accounting-periods"),
        api.get<any[]>("/salaries/employees"),
        api.get<any[]>("/salaries/items"),
        api.get<any[]>("/accounts?tree=false&isEnabled=true"),
      ]);
    periods.value = periodList;
    employees.value = empList;
    items.value = itemList;
    accounts.value = rawAccounts.filter((a: any) => a.isLeaf);
    if (!accountForm.value.expenseAccountId) {
      accountForm.value.expenseAccountId = accounts.value.find((a: any) => a.code === "6602" || a.code.startsWith("6602"))?.id ?? "";
    }
    if (!accountForm.value.payableAccountId) {
      accountForm.value.payableAccountId = accounts.value.find((a: any) => a.code === "2211" || a.code.startsWith("2211"))?.id ?? "";
    }
    if (!periodId.value && periods.value[0]) {
      periodId.value = periods.value[0].id;
      await load();
    }
  } finally {
    loading.value = false;
  }
}
async function generate() {
  if (!periodId.value || !accountForm.value.expenseAccountId || !accountForm.value.payableAccountId) {
    return ElMessage.warning("请先选择会计期间、工资费用科目和应付工资科目");
  }
  try {
    await ElMessageBox.confirm(
      "确认要为当前期间生成全体员工工资吗？此操作将创建工资单并过账凭证。",
      "确认生成工资",
      { type: "warning" },
    );
  } catch {
    return;
  }
  generating.value = true;
  try {
    await api.post(
      "/salaries/" + periodId.value + "/generate",
      accountForm.value,
    );
    await load();
    ElMessage.success("工资生成成功");
  } finally {
    generating.value = false;
  }
}
function openEmployee(row?: any) {
  employeeId.value = row?.id ?? "";
  employee.value = row
    ? {
        ...row,
        baseSalary: String(row.baseSalary),
        socialInsurance: String(row.socialInsurance),
        housingFund: String(row.housingFund),
      }
    : {
        employeeNo: "",
        name: "",
        baseSalary: "0",
        socialInsurance: "0",
        housingFund: "0",
        status: EMPLOYEE_STATUS.ACTIVE,
      };
  employeeDialog.value = true;
}
async function saveEmployee() {
  if (employeeId.value)
    await api.put("/salaries/employees/" + employeeId.value, employee.value);
  else await api.post("/salaries/employees", employee.value);
  employeeDialog.value = false;
  await support();
}
function openItem(row?: any) {
  itemId.value = row?.id ?? "";
  item.value = row
    ? { ...row, defaultAmount: String(row.defaultAmount) }
    : {
        code: "",
        name: "",
        category: "BONUS",
        defaultAmount: "0",
        enabled: true,
      };
  itemDialog.value = true;
}
async function saveItem() {
  if (itemId.value)
    await api.put("/salaries/items/" + itemId.value, item.value);
  else await api.post("/salaries/items", item.value);
  itemDialog.value = false;
  await support();
}
async function importFile(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (!periodId.value || !accountForm.value.expenseAccountId || !accountForm.value.payableAccountId) {
    return ElMessage.warning("请先选择会计期间、工资费用科目和应付工资科目再导入");
  }
  await api.uploadWithFields(
    "/salaries/" + periodId.value + "/import",
    file,
    accountForm.value,
  );
  ElMessage.success("工资数据导入并生成凭证成功");
  await load();
}
function downloadImportTemplate() {
  return api.download("/salaries/import-template", "工资批量导入模板.xlsx");
}
async function openPayDialog() {
  if (!periodId.value) return ElMessage.warning("请先选择会计期间");
  const defaultPayable = accountForm.value.payableAccountId || accounts.value.find((a: any) => a.code === "2211" || a.code.startsWith("2211"))?.id || "";
  const defaultBank = accounts.value.find((a: any) => a.code === "1002")
    ?? accounts.value.find((a: any) => a.code.startsWith("1002"))
    ?? accounts.value.find((a: any) => a.code.startsWith("1001"));
  const defaultTaxPayable = accounts.value.find((a: any) => a.code === "222116" || a.code.startsWith("222116"))?.id || "";
  payForm.value = {
    payableAccountId: defaultPayable,
    bankAccountId: defaultBank?.id || "",
    taxPayableAccountId: defaultTaxPayable,
    paymentDate: todayBusinessDate(),
    bankTransactionId: "",
  };
  const targetNet = Number(summary.value.netAmount ?? 0);
  const [unpostedRes, voucheredRes] = await Promise.all([
    api.get<{ items: any[] }>("/bank-transactions?voucherStatus=UNPOSTED&pageSize=100").catch(() => ({ items: [] })),
    api.get<{ items: any[] }>("/bank-transactions?voucherStatus=VOUCHERED&pageSize=100").catch(() => ({ items: [] })),
  ]);
  availableSalaryBankTxs.value = (unpostedRes.items ?? []).filter((tx: any) =>
    Number(tx.amount) < 0 && targetNet > 0 && Math.abs(Math.abs(Number(tx.amount)) - targetNet) < 0.005,
  );
  conflictingSalaryBankTxs.value = (voucheredRes.items ?? []).filter((tx: any) =>
    Number(tx.amount) < 0
    && targetNet > 0
    && Math.abs(Math.abs(Number(tx.amount)) - targetNet) < 0.005
    && tx.voucher?.status !== 3
    && tx.voucher?.sourceType === "BANK_TRANSACTION",
  );
  payDialog.value = true;
}
function handleSalaryBankTxChange(txId: number | "") {
  if (!txId) return;
  const bank1002 = accounts.value.filter((a: any) => a.code.startsWith("1002"));
  if (!bank1002.some((a: any) => a.id === payForm.value.bankAccountId)) {
    payForm.value.bankAccountId = bank1002[0]?.id ?? "";
  }
}
async function submitPay() {
  if (paying.value) return;
  if (!payForm.value.payableAccountId || !payForm.value.bankAccountId) {
    return ElMessage.warning("请选择应付工资科目和付款银行科目");
  }
  paying.value = true;
  try {
    const res = await api.post<any>(`/salaries/${periodId.value}/pay`, {
      payableAccountId: Number(payForm.value.payableAccountId),
      bankAccountId: Number(payForm.value.bankAccountId),
      ...(payForm.value.taxPayableAccountId ? { taxPayableAccountId: Number(payForm.value.taxPayableAccountId) } : {}),
      ...(payForm.value.paymentDate ? { paymentDate: payForm.value.paymentDate } : {}),
      ...(payForm.value.bankTransactionId ? { bankTransactionId: Number(payForm.value.bankTransactionId) } : {}),
    });
    payDialog.value = false;
    ElMessage.success(`工资发放凭证【${res.voucherNo}】已生成并入账`);
    await load();
  } finally {
    paying.value = false;
  }
}
async function cancelSalaryPayment() {
  if (!periodId.value) return;
  let res: { value: string };
  try {
    res = await ElMessageBox.prompt("请输入撤销工资发放原因", "撤销工资发放", {
      inputPlaceholder: "例如：人数/实发金额调整需重发",
      inputValidator: (v) => Boolean(v?.trim()) || "撤销原因不能为空",
    });
  } catch {
    return;
  }
  const result = await api.post<any>(`/salaries/${periodId.value}/payment/cancel`, { reason: res.value });
  ElMessage.success(`已撤销发放凭证【${result.voidedVoucherNo}】`);
  await load();
}
function exportFile() {
  return api.download(
    "/salaries/" + periodId.value + "/export",
    "salary-" + periodId.value + ".xlsx",
  );
}
async function cancelSalary(row: any) {
  let res: any;
  try {
    res = await ElMessageBox.prompt("请输入撤销原因", "撤销工资计提", {
      inputPattern: /\S+/,
      inputErrorMessage: "原因不能为空",
    });
  } catch {
    return;
  }
  const { value } = res;
  await api.post("/salaries/records/" + row.id + "/cancel", { reason: value });
  await load();
}
onMounted(support);
</script>
<template>
  <div class="page-grid">
    <section class="page-heading">
      <div>
        <h2>工资管理</h2>
        <p>工资单、工资项目、Excel 导入导出及自动凭证。</p>
      </div>
      <div>
        <el-button @click="openEmployee()">新增员工</el-button
        ><el-button @click="openItem()">新增工资项目</el-button>
      </div>
    </section>
    <el-card shadow="never"
      ><div class="toolbar">
        <el-select
          v-model="periodId"
          style="width: 150px"
          @change="
            resetPage();
            load();
          "
          ><el-option
            v-for="p in periods"
            :key="p.id"
            :label="p.periodCode"
            :value="p.id" /></el-select
        ><el-select
          v-model="accountForm.expenseAccountId"
          filterable
          placeholder="工资费用科目"
          style="width: 210px"
          ><el-option
            v-for="a in salaryExpenseOptions"
            :key="a.id"
            :label="a.code + ' ' + a.name"
            :value="a.id" /></el-select
        ><el-select
          v-model="accountForm.payableAccountId"
          filterable
          placeholder="应付工资科目"
          style="width: 210px"
          ><el-option
            v-for="a in salaryPayableOptions"
            :key="a.id"
            :label="a.code + ' ' + a.name"
            :value="a.id" /></el-select
        ><el-button
          type="primary"
          :loading="generating"
          :disabled="generating"
          @click="generate"
          >生成工资</el-button
        ><el-button
          v-if="!paymentStatus?.hasPaid"
          type="success"
          plain
          :disabled="!salaries.length"
          @click="openPayDialog"
          >发放工资</el-button
        ><template v-else>
          <el-tag type="success">已发:{{ paymentStatus.voucher?.voucherNo }}</el-tag>
          <el-button type="danger" plain size="small" @click="cancelSalaryPayment">撤销发放</el-button>
        </template><el-button @click="downloadImportTemplate">下载模板</el-button><label class="el-button"
          ><input type="file" accept=".xlsx" hidden @change="importFile" />导入
          Excel</label
        ><el-button @click="exportFile">导出 Excel</el-button>
      </div></el-card
    >
    <section class="summary-grid">
      <el-card shadow="never"
        ><div class="metric-label">员工数</div>
        <strong>{{ summary.employeeCount ?? 0 }}</strong></el-card
      ><el-card shadow="never"
        ><div class="metric-label">应发合计</div>
        <strong>{{ summary.grossAmount ?? 0 }}</strong></el-card
      ><el-card shadow="never"
        ><div class="metric-label">实发合计</div>
        <strong>{{ summary.netAmount ?? 0 }}</strong></el-card
      >
    </section>
    <el-card shadow="never"
      ><el-table
        table-layout="auto"
        v-loading="loading"
        :data="pagedSalaries"
        stripe
        ><el-table-column
          prop="employee.employeeNo"
          label="编号"
        /><el-table-column prop="employee.name" label="姓名" /><el-table-column
          prop="baseSalary"
          label="基本工资"
        /><el-table-column prop="bonus" label="奖金" /><el-table-column
          prop="allowance"
          label="补贴"
        /><el-table-column prop="deduction" label="扣款" /><el-table-column
          prop="socialInsurance"
          label="社保"
        /><el-table-column prop="housingFund" label="公积金" /><el-table-column
          prop="individualIncomeTax"
          label="个税"
        /><el-table-column prop="grossAmount" label="应发" /><el-table-column
          prop="netAmount"
          label="实发"
        /><el-table-column
          prop="voucher.voucherNo"
          label="凭证号"
        /><el-table-column label="状态"
          ><template #default="scope">{{
            scope.row.status === 2 ? "已记账" : "已撤销"
          }}</template></el-table-column
        ><el-table-column label="操作"
          ><template #default="scope"
            ><el-button
              v-if="scope.row.status === 2"
              text
              type="danger"
              @click="cancelSalary(scope.row)"
              >撤销</el-button
            ></template
          ></el-table-column
        ></el-table
      ><PaginationBar
        v-model:page="page"
        v-model:page-size="pageSize"
        :total="total"
    /></el-card>
    <div class="two-column">
      <el-card shadow="never"
        ><template #header><b>员工</b></template
        ><el-table
          table-layout="auto"
          v-loading="loading"
          :data="employees"
          size="small"
          ><el-table-column prop="employeeNo" label="编号" /><el-table-column
            prop="name"
            label="姓名"
          /><el-table-column
            prop="baseSalary"
            label="基本工资"
          /><el-table-column label="状态"
            ><template #default="scope">{{
              employeeStatusLabels[scope.row.status] ?? scope.row.status
            }}</template></el-table-column
          ><el-table-column label="操作"
            ><template #default="scope"
              ><el-button text @click="openEmployee(scope.row)"
                >编辑</el-button
              ></template
            ></el-table-column
          ></el-table
        ></el-card
      ><el-card shadow="never"
        ><template #header><b>工资项目</b></template
        ><el-table
          table-layout="auto"
          v-loading="loading"
          :data="items"
          size="small"
          ><el-table-column prop="code" label="编码" /><el-table-column
            prop="name"
            label="名称"
          /><el-table-column prop="category" label="类别" /><el-table-column
            prop="defaultAmount"
            label="金额"
          /><el-table-column label="操作"
            ><template #default="scope"
              ><el-button text @click="openItem(scope.row)"
                >编辑</el-button
              ></template
            ></el-table-column
          ></el-table
        ></el-card
      >
    </div>
  </div>
  <el-dialog
    v-model="employeeDialog"
    :title="employeeId ? '编辑员工' : '新增员工'"
    width="460px"
    ><el-form label-width="90px"
      ><el-form-item label="员工编号"
        ><el-input v-model="employee.employeeNo" /></el-form-item
      ><el-form-item label="姓名"
        ><el-input v-model="employee.name" /></el-form-item
      ><el-form-item label="基本工资"
        ><el-input v-model="employee.baseSalary" /></el-form-item
      ><el-form-item label="社保"
        ><el-input v-model="employee.socialInsurance" /></el-form-item
      ><el-form-item label="公积金"
        ><el-input v-model="employee.housingFund" /></el-form-item
      ><el-form-item label="状态"
        ><el-switch
          v-model="employee.status"
          :active-value="EMPLOYEE_STATUS.ACTIVE"
          :inactive-value="EMPLOYEE_STATUS.INACTIVE" /></el-form-item></el-form
    ><template #footer
      ><el-button @click="employeeDialog = false">取消</el-button
      ><el-button type="primary" @click="saveEmployee"
        >保存</el-button
      ></template
    ></el-dialog
  >
  <el-dialog
    v-model="itemDialog"
    :title="itemId ? '编辑工资项目' : '新增工资项目'"
    width="460px"
    ><el-form label-width="90px"
      ><el-form-item label="编码"><el-input v-model="item.code" /></el-form-item
      ><el-form-item label="名称"><el-input v-model="item.name" /></el-form-item
      ><el-form-item label="类别"
        ><el-select v-model="item.category"
          ><el-option label="奖金" value="BONUS" /><el-option
            label="补贴"
            value="ALLOWANCE" /><el-option
            label="扣款"
            value="DEDUCTION" /><el-option
            label="社保"
            value="SOCIAL_INSURANCE" /><el-option
            label="公积金"
            value="HOUSING_FUND" /></el-select></el-form-item
      ><el-form-item label="默认金额"
        ><el-input v-model="item.defaultAmount" /></el-form-item
      ><el-form-item label="启用"
        ><el-switch v-model="item.enabled" /></el-form-item></el-form
    ><template #footer
      ><el-button @click="itemDialog = false">取消</el-button
      ><el-button type="primary" @click="saveItem">保存</el-button></template
    ></el-dialog
  >
  <el-dialog v-model="payDialog" title="发放员工工资并生成付款凭证" width="540px">
    <el-alert
      type="info"
      :closable="false"
      show-icon
      style="margin-bottom: 14px"
      :title="`当前期间实发合计 ¥${Number(summary.netAmount ?? 0).toFixed(2)}，代扣个税合计 ¥${Number(summary.individualIncomeTax ?? 0).toFixed(2)}`"
    />
    <el-alert
      v-if="!availableSalaryBankTxs.length && conflictingSalaryBankTxs.length"
      type="warning"
      :closable="false"
      show-icon
      style="margin-bottom: 14px"
      :title="`防重记账提醒：检测到等额银行流水已在【银行流水】生成凭证（${conflictingSalaryBankTxs.map((tx: any) => tx.voucher?.voucherNo).filter(Boolean).join('、')}）。请先在银行流水撤销或核对后发放，以免重复记账！`"
    />
    <el-form label-width="120px">
      <el-form-item label="发放日期" required>
        <el-date-picker v-model="payForm.paymentDate" type="date" value-format="YYYY-MM-DD" style="width: 100%" />
      </el-form-item>
      <el-form-item label="应付工资科目" required>
        <el-select v-model="payForm.payableAccountId" filterable style="width: 100%">
          <el-option v-for="a in salaryPayableOptions" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="付款银行科目" required>
        <el-select v-model="payForm.bankAccountId" filterable style="width: 100%">
          <el-option v-for="a in salaryBankAccountOptions" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="代扣个税科目">
        <el-select v-model="payForm.taxPayableAccountId" filterable clearable placeholder="可选：222116 应交个人所得税" style="width: 100%">
          <el-option v-for="a in accounts.filter(acc => acc.code.startsWith('2221'))" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.id" />
        </el-select>
      </el-form-item>
      <el-form-item label="关联银行流水">
        <el-select v-model="payForm.bankTransactionId" clearable filterable placeholder="可选：绑定实发工资银行流出流水" no-data-text="暂无未入账且金额等于实发合计的流出流水" style="width: 100%" @change="handleSalaryBankTxChange">
          <el-option v-for="tx in availableSalaryBankTxs" :key="tx.id" :label="`${String(tx.transactionDate).slice(0, 10)} ${tx.payeeName ?? tx.summary ?? tx.transactionNo} ¥${Math.abs(Number(tx.amount)).toFixed(2)}`" :value="tx.id" />
        </el-select>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="payDialog = false">取消</el-button>
      <el-button type="primary" :loading="paying" :disabled="paying" @click="submitPay">确认发放并记账</el-button>
    </template>
  </el-dialog>
</template>
