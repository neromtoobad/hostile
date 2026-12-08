/** Deployed addresses on Base mainnet. No imports, so server code (the share-card function) can use
 *  them without pulling in the wallet libraries. */
export const FACTORY = "0xde8bEbCeeAC160DeC0C09C2286a1d29a564ee997" as const;
export const COINS = "0xf84A05F17545f52914c82eB89b8aDb52e02770D6" as const;
export const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const FACTORY_BLOCK = 59016290n;
export const STONKS_COIN_URL = "https://thestonks.exchange/t/";

export const basescan = (kind: "tx" | "address" | "token", v: string) => `https://basescan.org/${kind}/${v}`;

/** Solo play (you vs the market), one contract per round length. */
export const SOLO = {
  quick: { address: "0x37C61a04e041975855424333319E0dA35793bA8E", label: "Quick", round: "1-hour rounds" },
  daily: { address: "0x4ae87fF2dD8Fc4e4718b7C12F0F488625D15EF02", label: "Daily", round: "1-day rounds, from the New York open" },
} as const;
export type SoloKey = keyof typeof SOLO;
