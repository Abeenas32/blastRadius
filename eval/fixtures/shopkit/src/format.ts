import { currencyInfo } from "./currencies";
import type { Money } from "./money";

export function formatMoney(m: Money): string {
  const { symbol, decimals } = currencyInfo(m.currency);
  const sign = m.amount < 0 ? "-" : "";
  const abs = Math.abs(m.amount);
  if (decimals === 0) return `${sign}${symbol}${groupThousands(String(abs))}`;
  const unit = 10 ** decimals;
  const whole = Math.floor(abs / unit);
  const fraction = String(abs % unit).padStart(decimals, "0");
  return `${sign}${symbol}${groupThousands(String(whole))}.${fraction}`;
}

function groupThousands(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
