import { SetMetadata } from "@nestjs/common";

export const PUBLIC_KEY = "astra:public";
/** Route that does not need a session (login, logout, health). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
