export type CurrencyInfo = { symbol: string; decimals: number };

export const CURRENCIES: Record<string, CurrencyInfo> = {
  USD: { symbol: "$", decimals: 2 },
  EUR: { symbol: "€", decimals: 2 },
  JPY: { symbol: "¥", decimals: 0 },
};

export function currencyInfo(code: string): CurrencyInfo {
  const info = CURRENCIES[code];
  if (!info) throw new Error(`Unknown currency: ${code}`);
  return info;
}
