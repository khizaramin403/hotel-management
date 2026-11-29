import type { Role } from "@hotel/shared";

export interface AuthUser {
  id: number;
  role: Role;
  name: string;
  email: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Official @types/express global Request augmentation
  namespace Express {
    interface Request {
      user?: AuthUser;
      requestId?: string;
    }
  }
}
