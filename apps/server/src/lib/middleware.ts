import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { error } from "./responseFormat";
import { t, translateMessage, validationOptions } from "./i18n";

export function validateFields(
  shape: Record<string, z.ZodType>,
  source: "body" | "query" | "params" = "body", // 默认校验 body
) {
  const schema = z.object(shape);

  return (req: Request, res: Response, next: NextFunction) => {
    const data = req[source];
    const parseResult = schema.safeParse(data, validationOptions());
    if (!parseResult.success) {
      const errors = parseResult.error.issues.map((issue) => t`字段 ${issue.path.join(".")} ${translateMessage(issue.message)}`);
      console.error(errors);
      // ACT: 公共校验响应保留完整 issues 供调用方定位，同时把字段级原因放进 message；
      // 不再只返回“参数错误”，避免设置页与其它接口无法指出具体字段。
      return res.status(400).json(error(errors.join("；") || "参数错误", errors));
    }
    next();
  };
}
