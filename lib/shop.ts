// The shop's public details, shown on the landing page. A field left null hides the part of the
// page that needs it, so nothing half-filled or made up reaches customers.

type ShopDetails = {
  name: string;
  nameLocal: string;
  address: string[] | null; // one entry per line, e.g. ["Main Road, near the bus stand", "Town, District 4xxxxx"]
  mapUrl: string | null; // a Google Maps share link
  phone: string | null; // as it should be shown and dialled, e.g. "+91 98xxx xxxxx"
  whatsapp: string | null; // digits only, with the country code, e.g. "9198xxxxxxxx"
  hours: { days: string; time: string }[] | null; // e.g. [{ days: "Mon – Sat", time: "10 am – 8 pm" }]
};

export const shop: ShopDetails = {
  name: "Shri Ram Jewellers",
  nameLocal: "श्री राम ज्वेलर्स",
  address: null,
  mapUrl: null,
  phone: null,
  whatsapp: null,
  hours: null,
};

export const telHref = (phone: string) => `tel:${phone.replace(/[^\d+]/g, "")}`;

export const whatsappHref = (number: string, text = "Hello, I would like to ask about a design.") =>
  `https://wa.me/${number}?text=${encodeURIComponent(text)}`;

// The printed Tax Invoice is the shop's own artwork (public/bill-tax-invoice.svg, from the soft copy
// the user gave on 2026-12-23, with Virar (West) put right to (East)); only the values are filled in
// by the app. HSN of jewellery as the shop writes it, one part to a line: gold 7113 1910, silver 711 311.
export const HSN: { Gold: string[]; other: string[] } = { Gold: ["7113", "1910"], other: ["711", "311"] };

// The estimate (bill without GST) is laid out after the shop's red paper book.
export const estimateBook = {
  invocation: "॥ श्री गणेशाय नमः ॥",
  tagline: "Serving With Honesty",
  speciality: "SPE. IN: 91.6 HALLMARK HUID FANCY GOLD & SILVER ORNAMENTS",
  phones: "Satyaprakash - 9028669357 / Ram - 7758976290",
  address: "Shop. No 08, Vaishnavi Heritage, Naringi Bypass Road, Virar (East) 401 303",
  closed: "Friday Closed",
  signFor: "SHRI RAM JEWELLERS",
};
