import type { FastifyReply, FastifyRequest } from "fastify";
import { sendSuccess } from "../../common/http/response.js";
import type { TaxPeriodQuery } from "./dto/tax.dto.js";
import type { TaxService } from "./tax.service.js";

interface DeclarationBody extends TaxPeriodQuery { taxType: "VAT" | "SURCHARGE" | "CORPORATE_INCOME" }
interface DeclarationParams { id: number }

export class TaxController {
  constructor(private readonly service: TaxService) {}
  input = async (request: FastifyRequest<{ Querystring: TaxPeriodQuery }>, reply: FastifyReply) => sendSuccess(reply, await this.service.inputLedger(request.query));
  output = async (request: FastifyRequest<{ Querystring: TaxPeriodQuery }>, reply: FastifyReply) => sendSuccess(reply, await this.service.outputLedger(request.query));
  foundation = async (request: FastifyRequest<{ Querystring: TaxPeriodQuery }>, reply: FastifyReply) => sendSuccess(reply, await this.service.foundation(request.query));
  listDeclarations = async (request: FastifyRequest<{ Querystring: Partial<TaxPeriodQuery> }>, reply: FastifyReply) => sendSuccess(reply, await this.service.listDeclarations(request.query));
  declaration = async (request: FastifyRequest<{ Params: DeclarationParams }>, reply: FastifyReply) => sendSuccess(reply, await this.service.getDeclaration(request.params.id));
  exportDraft = async (request: FastifyRequest<{ Params: DeclarationParams }>, reply: FastifyReply) => reply.header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").header("content-disposition", `attachment; filename="tax-draft-${request.params.id}.xlsx"`).send(await this.service.exportDraft(request.params.id));
  prepare = async (request: FastifyRequest<{ Body: DeclarationBody }>, reply: FastifyReply) => sendSuccess(reply, await this.service.prepare(request.body.taxType, request.body, Number(request.user.sub)), "税务申报底稿已生成", 201);
  updateLines = async (request: FastifyRequest<{ Params: DeclarationParams; Body: { lines: Array<{ lineCode: string; adjustmentAmount: string; remark?: string }> } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.updateLines(request.params.id, request.body.lines, Number(request.user.sub)), "税务调整已保存");
  review = async (request: FastifyRequest<{ Params: DeclarationParams }>, reply: FastifyReply) => sendSuccess(reply, await this.service.review(request.params.id, Number(request.user.sub)), "税务申报底稿已复核");
  declare = async (request: FastifyRequest<{ Params: DeclarationParams; Body: { declarationNo: string } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.declare(request.params.id, request.body.declarationNo, Number(request.user.sub)), "税务申报已登记");
  inspectRisks = async (request: FastifyRequest<{ Params: DeclarationParams }>, reply: FastifyReply) => sendSuccess(reply, await this.service.inspectRisks(request.params.id), "税务风险自检完成");
  pay = async (request: FastifyRequest<{ Params: DeclarationParams; Body: { amount: string; paymentDate: string; paymentReference?: string; bankTransactionId?: number; bankAccountId?: number } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.pay(request.params.id, request.body, Number(request.user.sub)), "税款缴纳已登记");
  cancelPayment = async (request: FastifyRequest<{ Params: { paymentId: number }; Body: { reason: string } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.cancelPayment(request.params.paymentId, request.body.reason, { actorId: Number(request.user.sub), role: request.user.role }), "已撤销税款缴纳并作废关联凭证");
  accrueSurcharges = async (request: FastifyRequest<{ Body: { periodId: number } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.accrueSurcharges(request.body.periodId, { actorId: Number(request.user.sub), role: request.user.role }), "附加税费计提凭证生成成功", 201);
  surchargeStatus = async (request: FastifyRequest<{ Params: { periodId: number } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.getSurchargeStatus(request.params.periodId));
  cancelSurcharges = async (request: FastifyRequest<{ Params: { periodId: number }; Body: { reason: string } }>, reply: FastifyReply) => sendSuccess(reply, await this.service.cancelSurcharges(request.params.periodId, request.body.reason, { actorId: Number(request.user.sub), role: request.user.role }), "已撤销附加税计提凭证");
}
