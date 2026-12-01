import express, {
  type ErrorRequestHandler,
  type RequestHandler,
} from "express";
import { PlannerError, reject } from "./errors.ts";

const requireJson: RequestHandler = (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!["GET", "HEAD"].includes(req.method) && !req.is("application/json")) {
    next(new PlannerError(415, "CONTENT_TYPE", "请使用 JSON 提交请求。"));
    return;
  }
  next();
};

export const jsonRequests = [requireJson, express.json({ limit: "2mb" })];

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ code: "NOT_FOUND", message: "找不到请求的资源。" });
};

export const formatError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof PlannerError) {
    res.status(error.status).json(error.details);
  } else if (error.status === 400 || error.status === 413) {
    res
      .status(error.status)
      .json({ code: "BAD_BODY", message: "提交内容无效或过长。" });
  } else {
    console.error("API request failed:", error.code ?? error.name);
    res
      .status(500)
      .json({ code: "SERVER_ERROR", message: "请求未完成。请重试。" });
  }
};

export function integer(value: unknown, fallback = 0) {
  if (value === undefined) return fallback;
  if (
    typeof value !== "string" ||
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    reject("BAD_QUERY", "查询参数无效。");
  }
  return Number(value);
}
