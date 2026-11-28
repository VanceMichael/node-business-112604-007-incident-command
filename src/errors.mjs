// 业务错误：携带稳定错误码与 HTTP 状态，供接口层统一返回。
export class DomainError extends Error {
  constructor(code, message, status = 422, details) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

export const ERROR_STATUS = {
  VALIDATION: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
};

export const fail = (code, message, status = 422, details) => {
  throw new DomainError(code, message, status, details);
};
