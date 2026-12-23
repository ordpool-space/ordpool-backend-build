"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiErrorHandler = exports.handleError = void 0;
const http_1 = require("http");
const logger_1 = __importDefault(require("../logger"));
function handleError(req, res, statusCode, errorMessage) {
    if (req.accepts('json')) {
        res.status(statusCode).json({ error: errorMessage });
    }
    else {
        res.status(statusCode).send(errorMessage);
    }
}
exports.handleError = handleError;
function apiErrorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }
    const status = err?.status >= 400 && err?.status < 500 ? err.status : 500;
    if (status === 500) {
        logger_1.default.err(`Unhandled error on ${req.method} ${req.path}: ${err?.stack ?? err}`);
    }
    handleError(req, res, status, http_1.STATUS_CODES[status]);
}
exports.apiErrorHandler = apiErrorHandler;
