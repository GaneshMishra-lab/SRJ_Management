import { grams, inr } from "@/lib/format";

// A balance in words: what the shop owes the karigar, or what they hold of the shop's.
export const fineBalance = (value: number) => (value > 0 ? `${grams(value)} to give` : value < 0 ? `${grams(-value)} held by them` : "Nil");
export const labourBalance = (value: number) => (value > 0 ? `${inr(value)} to pay` : value < 0 ? `${inr(-value)} paid ahead` : "Nil");
