import type { OwedPrice } from "./store.js";
export interface ComputeHold {
  provider: string;
  providerId: string;
  epoch: number;
  from: number;
  to?: number;
  prices?: readonly OwedPrice[];
}
