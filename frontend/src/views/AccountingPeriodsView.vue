<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useRouter } from "vue-router";
import { useAuthStore } from "../stores/auth";
import { api } from "../utils/api";
import { formatOperationTime } from "../utils/date";

interface Period {
  id: number; year: number; month: number; periodCode: string; startDate: string; endDate: string;
  status: number; closedAt: string | null; closedBy: { displayName: string } | null;
}

const PERIOD_STATUS = { OPEN: 0, CLOSED: 1, LOCKED: 2 } as const;
const periodLabels: Record<number, string> = { 0: "\u6253\u5f00", 1: "\u5df2\u5173\u8d26", 2: "\u5df2\u9501\u5b9a" };
const router = useRouter();
const auth = useAuthStore();
const rows = ref<Period[]>([]); const loading = ref(false); const visible = ref(false);
const batchVisible = ref(false); const batchYear = ref(new Date().getFullYear() + 1); const batchLoading = ref(false);
const checklistVisible = ref(false); const checklist = ref<any>({ ready: false, checks: [] }); const checklistPeriod = ref<Period>();
const form = reactive({ year: new Date().getFullYear(), month: new Date().getMonth() + 1 });
const editVisible = ref(false); const editingId = ref<number | "">("");
const editForm = reactive({ year: new Date().getFullYear(), month: new Date().getMonth() + 1, startDate: "", endDate: "" });
const isAdmin = computed(() => auth.canManageAccounting);

const closingSuiteVisible = ref(false);
const suitePeriod = ref<Period>();
const accounts = ref<any[]>([]);
const suiteProfitAccountId = ref<number | "">("");
const closingSuiteLoading = ref(false);
const suiteResult = ref<{ taxVoucher?: string; pnlVoucher?: string } | null>(null);

const suiteStatus = ref<{
  hasClosed: boolean;
  voucher?: any;
  vouchers?: any[];
  duplicateCount: number;
} | null>(null);
const suiteSurchargeStatus = ref<{ hasAccrued: boolean; voucher: any | null } | null>(null);

async function load() { loading.value = true; try { rows.value = await api.get<Period[]>('/accounting-periods'); } finally { loading.value = false; } }
async function create() { await api.post('/accounting-periods', form); visible.value = false; ElMessage.success('会计期间已创建'); await load(); }
async function batchCreateYear() {
  if (batchLoading.value) return;
  batchLoading.value = true;
  try {
    const res = await api.post<{ createdCount: number; skippedCount: number }>('/accounting-periods/batch', { year: batchYear.value });
    batchVisible.value = false;
    ElMessage.success(`已为 ${batchYear.value} 年生成 ${res.createdCount} 个会计期间（跳过 ${res.skippedCount} 个已存在期间）`);
    await load();
  } finally {
    batchLoading.value = false;
  }
}
function openEdit(row: Period) {
  editingId.value = row.id;
  Object.assign(editForm, { year: row.year, month: row.month, startDate: date(row.startDate), endDate: date(row.endDate) });
  editVisible.value = true;
}
async function updatePeriod() {
  await api.put(`/accounting-periods/${editingId.value}`, editForm);
  editVisible.value = false;
  ElMessage.success('会计期间已修改');
  await load();
}
async function closePeriod(row: Period) {
  await inspect(row);
  if (!checklist.value.ready) return ElMessage.warning('月结检查存在阻断项，请先处理');
  try {
    await ElMessageBox.confirm(`确认关闭 ${row.periodCode}？关闭后该期间凭证不能再新增、修改、删除或审核。`, '月末关账', { type: 'warning' });
  } catch { return; }
  await api.post(`/accounting-periods/${row.id}/close`); checklistVisible.value = false; ElMessage.success('已关账'); await load();
}
async function inspect(row: Period) { checklistPeriod.value = row; checklist.value = await api.get(`/accounting-periods/${row.id}/close-checklist`); checklistVisible.value = true; }
async function reopen(row: Period) {
  try {
    await ElMessageBox.confirm(`确认反关账 ${row.periodCode}？`, '反关账', { type: 'warning' });
  } catch { return; }
  await api.post(`/accounting-periods/${row.id}/reopen`); ElMessage.success('已反关账'); await load();
}
async function loadSuiteStatus() {
  if (!suitePeriod.value) return;
  const [pnl, surcharge] = await Promise.all([
    api.get<any>(`/year-end-closings/monthly-pnl/${suitePeriod.value.id}/status`).catch(() => null),
    api.get<{ hasAccrued: boolean; voucher: any | null }>(`/tax/surcharges/${suitePeriod.value.id}/status`).catch(() => null),
  ]);
  suiteStatus.value = pnl;
  suiteSurchargeStatus.value = surcharge;
}
async function openClosingSuite(period: Period) {
  suitePeriod.value = period;
  suiteResult.value = null;
  closingSuiteVisible.value = true;
  await loadSuiteStatus();
  if (!accounts.value.length) {
    try {
      const list = await api.get<any[]>("/accounts?tree=false&isEnabled=true");
      accounts.value = list.filter((a: any) => a.isLeaf);
      const defaultProfit = accounts.value.find((a: any) => a.code === '4103' || a.name?.includes('本年利润'));
      if (defaultProfit) {
        suiteProfitAccountId.value = defaultProfit.id;
      }
    } catch {
      // ignore
    }
  }
}
async function handleAccrueSurcharges() {
  if (!suitePeriod.value) return;
  closingSuiteLoading.value = true;
  try {
    const res = await api.post<any>('/tax/accrue-surcharges', { periodId: suitePeriod.value.id });
    const voucherNo = res?.voucherNo || res?.voucher?.voucherNo || '已生成';
    ElMessage.success(`附加税费计提凭证生成成功：${voucherNo}`);
    if (!suiteResult.value) suiteResult.value = {};
    suiteResult.value.taxVoucher = voucherNo;
    await loadSuiteStatus();
  } finally {
    closingSuiteLoading.value = false;
  }
}
async function handleCancelSuiteSurcharges() {
  if (!suitePeriod.value) return;
  let res: { value: string };
  try {
    res = await ElMessageBox.prompt("请输入撤销原因", "撤销附加税计提凭证", {
      inputValidator: (v) => Boolean(v?.trim()) || "撤销原因不能为空",
    });
  } catch {
    return;
  }
  closingSuiteLoading.value = true;
  try {
    const out = await api.post<any>(`/tax/surcharges/${suitePeriod.value.id}/cancel`, { reason: res.value });
    if (suiteResult.value) suiteResult.value.taxVoucher = undefined;
    ElMessage.success(`已撤销附加税计提凭证（${out.voidedVoucherNo ?? ""}）`);
    await loadSuiteStatus();
  } finally {
    closingSuiteLoading.value = false;
  }
}
async function handleCloseMonthlyPnl() {
  if (!suitePeriod.value) return;
  closingSuiteLoading.value = true;
  try {
    const body: any = { periodId: suitePeriod.value.id };
    if (suiteProfitAccountId.value) {
      body.profitAccountId = Number(suiteProfitAccountId.value);
    }
    const res = await api.post<any>('/year-end-closings/monthly-pnl', body);
    const voucherNo = res?.voucherNo || res?.voucher?.voucherNo || '已生成';
    ElMessage.success(`月度账结损益凭证生成成功：${voucherNo}`);
    await loadSuiteStatus();
  } finally {
    closingSuiteLoading.value = false;
  }
}
async function handleCancelSuiteMonthlyPnl() {
  if (!suitePeriod.value) return;
  try {
    await ElMessageBox.confirm(
      suiteStatus.value && suiteStatus.value.duplicateCount > 1
        ? `检测到当前期间存在 ${suiteStatus.value.duplicateCount} 张重复生成的损益结转凭证，导致借贷不平衡！确认一键全部撤销并作废吗？`
        : "确认撤销当前会计期间的月度损益结转吗？撤销后结转凭证将被作废，您可以重新执行损益结转。",
      "撤销月度损益结转",
      { type: "warning", confirmButtonText: "确认撤销", cancelButtonText: "取消" }
    );
  } catch {
    return;
  }
  closingSuiteLoading.value = true;
  try {
    const res = await api.post<any>("/year-end-closings/monthly-pnl/cancel", {
      periodId: suitePeriod.value.id,
      reason: "用户手动撤销并重结",
    });
    ElMessage.success(`已成功撤销 ${res?.voidedCount ?? 1} 张结转凭证`);
    suiteResult.value = null;
    await loadSuiteStatus();
  } finally {
    closingSuiteLoading.value = false;
  }
}
function date(value: string | null) { return value ? value.slice(0, 10) : '-'; }
function handleCheckRoute(row: any) {
  const period = checklistPeriod.value;
  checklistVisible.value = false;
  if (row?.code === "PROFIT_LOSS" && period) {
    void openClosingSuite(period);
    return;
  }
  router.push(row?.route || "/");
}
onMounted(load);
</script>

<template>
  <div class="page-grid">
    <section class="page-heading">
      <div><h2>会计期间</h2><p>维护月度期间并执行月末关账控制。</p></div>
      <div v-if="isAdmin" class="toolbar">
        <el-button @click="batchVisible = true">批量生成全年</el-button>
        <el-button type="primary" @click="visible = true">创建期间</el-button>
      </div>
    </section>
    <el-card shadow="never">
      <el-table table-layout="auto" v-loading="loading" :data="rows" stripe>
        <el-table-column prop="periodCode" label="期间" />
        <el-table-column label="开始日期"><template #default="{ row }">{{ date(row.startDate) }}</template></el-table-column>
        <el-table-column label="结束日期"><template #default="{ row }">{{ date(row.endDate) }}</template></el-table-column>
        <el-table-column label="状态"><template #default="{ row }"><el-tag :type="row.status === PERIOD_STATUS.OPEN ? 'success' : row.status === PERIOD_STATUS.LOCKED ? 'danger' : 'info'">{{ periodLabels[row.status] ?? row.status }}</el-tag></template></el-table-column>
        <el-table-column label="关账人"><template #default="{ row }">{{ row.closedBy?.displayName ?? '-' }}</template></el-table-column>
        <el-table-column label="关账时间"><template #default="{ row }">{{ formatOperationTime(row.closedAt) }}</template></el-table-column>
        <el-table-column v-if="isAdmin" label="操作"><template #default="{ row }"><el-button v-if="row.status === PERIOD_STATUS.OPEN" link type="primary" @click="openClosingSuite(row)">期末结转</el-button><el-button v-if="row.status === PERIOD_STATUS.OPEN" link type="primary" @click="openEdit(row)">编辑</el-button><el-button v-if="row.status === PERIOD_STATUS.OPEN" link @click="inspect(row)">月结检查</el-button><el-button v-if="row.status === PERIOD_STATUS.OPEN" link type="danger" @click="closePeriod(row)">关账</el-button><el-button v-else-if="row.status === PERIOD_STATUS.CLOSED" link type="primary" @click="reopen(row)">反关账</el-button></template></el-table-column>
      </el-table>
    </el-card>
    <el-dialog v-model="visible" title="创建会计期间" width="360px">
      <el-form label-width="70px"><el-form-item label="年度"><el-input-number v-model="form.year" :min="2000" :max="9999" /></el-form-item><el-form-item label="月份"><el-select v-model="form.month"><el-option v-for="n in 12" :key="n" :value="n" :label="`${n}月`" /></el-select></el-form-item></el-form>
      <template #footer><el-button @click="visible = false">取消</el-button><el-button type="primary" @click="create">创建</el-button></template>
    </el-dialog>
    <el-dialog v-model="batchVisible" title="批量生成全年会计期间" width="400px">
      <el-alert type="info" :closable="false" show-icon style="margin-bottom: 14px" title="一次性生成指定年度 1 月至 12 月共 12 个会计期间，已存在的月份将自动跳过。" />
      <el-form label-width="90px">
        <el-form-item label="目标年度"><el-input-number v-model="batchYear" :min="2000" :max="9999" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="batchVisible = false">取消</el-button>
        <el-button type="primary" :loading="batchLoading" :disabled="batchLoading" @click="batchCreateYear">一键生成 12 个期间</el-button>
      </template>
    </el-dialog>
    <el-dialog v-model="editVisible" title="修改会计期间" width="460px">
      <el-form label-width="90px">
        <el-form-item label="年度"><el-input-number v-model="editForm.year" :min="2000" :max="9999" /></el-form-item>
        <el-form-item label="月份"><el-select v-model="editForm.month"><el-option v-for="n in 12" :key="n" :value="n" :label="`${n}月`" /></el-select></el-form-item>
        <el-form-item label="开始日期"><el-date-picker v-model="editForm.startDate" type="date" value-format="YYYY-MM-DD" style="width:100%" /></el-form-item>
        <el-form-item label="结束日期"><el-date-picker v-model="editForm.endDate" type="date" value-format="YYYY-MM-DD" style="width:100%" /></el-form-item>
      </el-form>
      <el-alert type="info" :closable="false" title="期间编号与日期范围相互独立，可设置跨月范围；日期范围不能与其他期间重叠。" />
      <template #footer><el-button @click="editVisible = false">取消</el-button><el-button type="primary" :disabled="!editForm.startDate || !editForm.endDate" @click="updatePeriod">保存</el-button></template>
    </el-dialog>
    <el-dialog v-model="closingSuiteVisible" :title="`期末自动结转套件 - ${suitePeriod?.periodCode ?? ''}`" width="600px">
      <div v-loading="closingSuiteLoading">
        <el-alert
          type="info"
          :closable="false"
          show-icon
          title="中国企业会计准则 (CAS) 期末规范结账流程"
          description="按照标准核算规范，期末关账前需依次执行：1. 附加税费自动计提 2. 月度账结损益转入本年利润 3. 月结阻断项检查与试算平衡。"
          style="margin-bottom: 20px"
        />

        <el-card shadow="never" style="margin-bottom: 16px;">
          <template #header>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span style="font-weight:600;">第一步：一键计提附加税费</span>
              <el-tag size="small" type="primary">增值税附加</el-tag>
            </div>
          </template>
          <p style="font-size: 13px; color: #606266; margin-top: 0;">
            自动扫描当期增值税应交税额，按法定费率（城市维护建设税 7%、教育费附加 3%、地方教育附加 2%）自动生成计提凭证，计入「税金及附加」与「应交税费」。
          </p>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top: 12px;">
            <span v-if="suiteSurchargeStatus?.hasAccrued || suiteResult?.taxVoucher" style="color: #67c23a; font-size: 13px;">
              ✓ 已生成凭证：<strong>{{ suiteSurchargeStatus?.voucher?.voucherNo || suiteResult?.taxVoucher }}</strong>
            </span>
            <span v-else style="color: #909399; font-size: 13px;">尚未生成当期计提凭证</span>
            <div style="display: flex; gap: 8px;">
              <el-button v-if="suiteSurchargeStatus?.hasAccrued" type="danger" plain size="small" :loading="closingSuiteLoading" @click="handleCancelSuiteSurcharges">撤销计提</el-button>
              <el-button type="primary" plain :disabled="suiteSurchargeStatus?.hasAccrued" @click="handleAccrueSurcharges">立即计提附加税费</el-button>
            </div>
          </div>
        </el-card>

        <el-card shadow="never" style="margin-bottom: 16px;">
          <template #header>
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span style="font-weight:600;">第二步：月度账结损益</span>
              <el-tag size="small" type="success">损益清零</el-tag>
            </div>
          </template>
          <p style="font-size: 13px; color: #606266; margin-top: 0;">
            自动扫描当期所有损益类科目（收入、成本、税金、期间费用、营业外收支等）期末发生额，结转至「本年利润」科目，使当期损益类科目期末余额归零。
          </p>
          <el-form label-width="110px" style="margin-top: 12px;">
            <el-form-item label="本年利润科目">
              <el-select v-model="suiteProfitAccountId" filterable placeholder="请选择本年利润科目" style="width: 100%">
                <el-option v-for="a in accounts" :key="a.id" :label="`${a.code} ${a.name}`" :value="a.id" />
              </el-select>
            </el-form-item>
          </el-form>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top: 12px;">
            <div>
              <template v-if="suiteStatus?.hasClosed">
                <span style="color: #67c23a; font-size: 13px;">
                  ✓ 已生成凭证：<strong>{{ suiteStatus.vouchers?.map((v: any) => v.voucherNo).join('、') }}</strong>
                </span>
                <el-tag v-if="suiteStatus.duplicateCount > 1" type="danger" size="small" style="margin-left: 8px;">
                  ⚠️ 重复凭证 {{ suiteStatus.duplicateCount }} 张
                </el-tag>
              </template>
              <span v-else style="color: #909399; font-size: 13px;">尚未生成当期损益结转凭证</span>
            </div>
            <div style="display: flex; gap: 8px;">
              <el-button
                v-if="suiteStatus?.hasClosed"
                type="danger"
                plain
                :loading="closingSuiteLoading"
                @click="handleCancelSuiteMonthlyPnl"
              >
                {{ suiteStatus.duplicateCount > 1 ? '一键撤销重复凭证' : '撤销结转' }}
              </el-button>
              <el-button
                type="success"
                plain
                :disabled="!suiteProfitAccountId || suiteStatus?.hasClosed"
                :loading="closingSuiteLoading"
                @click="handleCloseMonthlyPnl"
              >
                立即结转损益
              </el-button>
            </div>
          </div>
        </el-card>
      </div>
      <template #footer>
        <el-button @click="closingSuiteVisible = false">关闭</el-button>
        <el-button type="primary" @click="closingSuiteVisible = false; inspect(suitePeriod!)">下一步：月结检查 →</el-button>
      </template>
    </el-dialog>
    <el-drawer v-model="checklistVisible" :title="`${checklistPeriod?.periodCode ?? ''} 月结检查`" size="580px"><el-alert :type="checklist.ready?'success':'error'" :title="checklist.ready?'可以关账':'存在阻断项，暂不能关账'" :closable="false"/><el-table :data="checklist.checks" class="close-checks"><el-table-column prop="name" label="检查项目"/><el-table-column label="结果" width="90"><template #default="{row}"><el-tag :type="row.level==='PASS'?'success':row.level==='WARN'?'warning':'danger'">{{row.level==='PASS'?'通过':row.level==='WARN'?'提醒':'阻断'}}</el-tag></template></el-table-column><el-table-column prop="message" label="说明"/><el-table-column label="操作" width="90"><template #default="{row}"><el-button v-if="row.route&&row.level!=='PASS'" link type="primary" @click="handleCheckRoute(row)">处理 →</el-button></template></el-table-column></el-table><template #footer><el-button v-if="checklistPeriod" @click="inspect(checklistPeriod)">重新检查</el-button><el-button v-if="checklist.ready&&checklistPeriod" type="primary" @click="closePeriod(checklistPeriod)">确认关账</el-button></template></el-drawer>
  </div>
</template>
