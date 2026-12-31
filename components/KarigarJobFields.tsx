"use client";

import { useState } from "react";
import { Field, Grams, Rupees, SelectField } from "@/components/ui";
import { grams, inr } from "@/lib/format";
import { CARATS, jobFine, jobLabour } from "@/lib/karigar-calc";
import { STANDARDS, Standard } from "@/lib/standards";

// What a karigar says a job took. Picking a carat fills in its usual melting, which can be typed over.
export function KarigarJobFields({ metal: initialMetal }: { metal: "Gold" | "Silver" }) {
  const [metal, setMetal] = useState<string>(initialMetal);
  const [standard, setStandard] = useState<Standard>("100");
  const [carat, setCarat] = useState("");
  const [values, setValues] = useState({ weight: "", melting: "", wastage: "", making: "", extra: "" });
  const set = (name: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [name]: event.target.value });
  const [weight, melting, wastage, making, extra] = [values.weight, values.melting, values.wastage, values.making, values.extra].map(Number);

  return (
    <>
      <div className="grid grid-cols-2 gap-4">
        <SelectField label="Metal" name="metal" value={metal} onChange={(event) => { setMetal(event.target.value); setCarat(""); }} options={["Gold", "Silver"]} />
        {metal === "Gold" && (
          <SelectField
            label="Carat"
            value={carat}
            onChange={(event) => {
              setCarat(event.target.value);
              const found = CARATS.find((c) => c.label === event.target.value);
              if (found) setValues({ ...values, melting: String(found.melting) });
            }}
            options={[{ value: "", label: "Other" }, ...CARATS.map((c) => ({ value: c.label, label: c.label }))]}
          />
        )}
      </div>
      <div className="grid grid-cols-3 gap-4">
        <Grams label="Weight used (g)" name="weight" min="0" value={values.weight} onChange={set("weight")} />
        <Field label="Melting (%)" name="melting" type="number" step="0.001" min="0" max="100" value={values.melting} onChange={set("melting")} />
        <Field label="Wastage (%)" name="wastage" type="number" step="0.001" min="0" value={values.wastage} onChange={set("wastage")} />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Rupees label="Making (₹/g)" name="making" min="0" value={values.making} onChange={set("making")} />
        <Rupees label="Extra charges (₹)" name="extra" min="0" value={values.extra} onChange={set("extra")} />
      </div>
      <SelectField label="Fine counted in" name="standard" value={standard} onChange={(event) => setStandard(event.target.value as Standard)} options={[...STANDARDS]} />
      <p className="text-sm text-fg-2">
        Adds <span className="font-medium text-fg">{grams(jobFine(weight, melting, wastage, standard))}</span> fine ({standard}) and{" "}
        <span className="font-medium text-fg">{inr(jobLabour(weight, making, extra))}</span> to the karigar&apos;s account.
      </p>
    </>
  );
}
