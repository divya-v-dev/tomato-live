/** Every error leaves the API as { error: { code, message, details? } }. */
export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = () => new AppError(403, 'FORBIDDEN', 'You are not allowed to do this');
export const conflict = (code: string, message: string) => new AppError(409, code, message);
