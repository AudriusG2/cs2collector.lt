import Link from "next/link";
import { formatNum } from "@/lib/format";
import { CATEGORY_LABELS, wearShort } from "@/lib/items";
import type { InventoryItem } from "@/lib/types";
import { Money } from "@/components/Currency";

const MAX_PRICED_ROWS = 150;

const bestValue = (i: InventoryItem) => Math.max(i.buffTotalEur ?? -1, i.totalEur ?? -1);
/** Steam verte, o jei Steam kainos nera — Buff */
const steamFirst = (i: InventoryItem) => i.totalEur ?? i.buffTotalEur ?? 0;

/**
 * Inventoriaus detalizacija: verte pagal kategorijas, daiktai su kaina (Steam ir
 * Buff greta) ir atskirai daiktai be jokios kainos su priezastimi.
 * Naudojama /inventorius ir /mano.
 */
export function InventoryBreakdown({ items }: { items: InventoryItem[] }) {
  const priced = items
    .filter((i) => i.totalEur != null || i.buffTotalEur != null)
    .sort((a, b) => bestValue(b) - bestValue(a));
  const unpriced = items.filter((i) => i.totalEur == null && i.buffTotalEur == null);

  const byCategory = new Map<string, number>();
  for (const it of priced) byCategory.set(it.category, (byCategory.get(it.category) ?? 0) + steamFirst(it));
  const categories = [...byCategory.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const categoriesTotal = categories.reduce((s, [, v]) => s + v, 0);
  const withoutSteam = priced.filter((i) => i.totalEur == null).reduce((s, i) => s + i.count, 0);
  const withoutBuff = priced.filter((i) => i.buffTotalEur == null).reduce((s, i) => s + i.count, 0);

  const shown = priced.slice(0, MAX_PRICED_ROWS);
  const steamTotal = priced.reduce((s, i) => s + (i.totalEur ?? 0), 0);
  const buffTotal = priced.reduce((s, i) => s + (i.buffTotalEur ?? 0), 0);
  const unpricedTotal = unpriced.reduce((s, i) => s + i.count, 0);
  const notMarketable = unpriced.filter((i) => !i.marketable).reduce((s, i) => s + i.count, 0);

  return (
    <div className="flex flex-col gap-8">
      {categories.length > 0 && (
        <section>
          <h2 className="mb-3 text-lg font-bold text-white">Vertė pagal kategoriją</h2>
          <div className="flex flex-col gap-2">
            {categories.map(([cat, val]) => {
              const pct = categoriesTotal > 0 ? (val / categoriesTotal) * 100 : 0;
              return (
                <div key={cat} className="flex items-center gap-3">
                  <span className="w-32 shrink-0 text-sm text-ink-300">
                    {CATEGORY_LABELS[cat as keyof typeof CATEGORY_LABELS] ?? cat}
                  </span>
                  <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-ink-800">
                    {/* SVG plotis yra atributas, ne style="", todėl tinka griežtai CSP */}
                    <svg className="block h-full w-full" viewBox="0 0 100 1" preserveAspectRatio="none" aria-hidden>
                      <rect width={Math.max(2, pct)} height="1" className="fill-brand-500" />
                    </svg>
                  </div>
                  <span className="w-24 shrink-0 text-right text-sm font-semibold tabular-nums text-ink-200">
                    <Money eur={val} />
                  </span>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] text-ink-400">
            Pagal Steam Market kainas{withoutSteam > 0 && `; ${formatNum(withoutSteam)} daiktų be Steam kainos įskaičiuoti Buff kaina`}.
          </p>
        </section>
      )}

      {priced.length > 0 && (
        <section>
          <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
            <h2 className="text-lg font-bold text-white">Daiktai su kaina</h2>
            <span className="text-xs text-ink-400">
              {formatNum(priced.reduce((s, i) => s + i.count, 0))} daiktų · Steam <Money eur={steamTotal} /> · Buff{" "}
              <Money eur={buffTotal} />
            </span>
          </div>
          <div className="overflow-x-auto rounded-xl border border-ink-700">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="bg-ink-850">
                <tr className="text-left text-[11px] uppercase tracking-wider text-ink-400">
                  <th className="px-4 py-3 font-semibold">Prekė</th>
                  <th className="px-4 py-3 text-right font-semibold">Kiekis</th>
                  <th className="px-4 py-3 text-right font-semibold">Steam</th>
                  <th className="px-4 py-3 text-right font-semibold">Buff</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink-700/70">
                {shown.map((it) => (
                  <tr key={it.hash} className="bg-ink-900/40 transition-colors hover:bg-ink-800/60">
                    <td className="px-4 py-2.5">
                      <ItemCell item={it} linkToSkin={it.totalEur != null} />
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-ink-400">{it.count}</td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      <PriceCell total={it.totalEur} unit={it.unitEur} count={it.count} className="text-ink-200" />
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">
                      <PriceCell
                        total={it.buffTotalEur}
                        unit={it.buffUnitEur}
                        count={it.count}
                        className="font-bold text-brand-400"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-ink-400">
            Steam — pigiausias Steam Market pasiūlymas. Buff — pigiausias Buff.market pasiūlymas (Buff kainos yra
            doleriais, rodome perskaičiuotas pasirinkta valiuta); paprastai artimesnis realiai prekiautojų kainai.
            {withoutSteam > 0 && ` ${formatNum(withoutSteam)} daiktų turi tik Buff kainą,`}
            {withoutBuff > 0 && ` ${formatNum(withoutBuff)} — tik Steam kainą (Buff jų šiuo metu neparduoda arba dar nesurinko).`}
            {priced.length > shown.length && ` Rodoma ${shown.length} brangiausių iš ${formatNum(priced.length)}.`}
          </p>
        </section>
      )}

      {unpriced.length > 0 && (
        <section>
          <div className="mb-3">
            <h2 className="text-lg font-bold text-white">Daiktai be kainos</h2>
            <p className="mt-1 text-xs leading-relaxed text-ink-400">
              {formatNum(unpricedTotal)} daiktų į sumą neįskaičiuota.
              {notMarketable > 0 && ` ${formatNum(notMarketable)} iš jų Steam Market neparduodami (medaliai, monetos, C4 ir pan.).`}
              {unpricedTotal - notMarketable > 0 &&
                ` ${formatNum(unpricedTotal - notMarketable)} parduodami, bet jų kainos neturime nei iš Steam, nei iš Buff.`}
            </p>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {unpriced.map((it) => (
              <div
                key={it.hash}
                className="flex items-center gap-3 rounded-lg border border-ink-700 bg-ink-900/40 px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <ItemCell item={it} />
                </div>
                {it.count > 1 && <span className="text-xs tabular-nums text-ink-400">×{it.count}</span>}
                {it.marketable ? (
                  <a
                    href={`https://steamcommunity.com/market/listings/730/${encodeURIComponent(it.hash)}`}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="shrink-0 rounded-md border border-ink-600 px-2 py-1 text-[11px] text-ink-300 hover:border-brand-600 hover:text-brand-400"
                  >
                    Kaina Steam ↗
                  </a>
                ) : (
                  <span className="shrink-0 rounded-md bg-ink-800 px-2 py-1 text-[11px] text-ink-400">
                    Neparduodamas
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function PriceCell({
  total,
  unit,
  count,
  className,
}: {
  total: number | null;
  unit: number | null;
  count: number;
  className: string;
}) {
  if (total == null) return <span className="text-ink-600">—</span>;
  return (
    <span className="inline-flex flex-col items-end">
      <span className={className}><Money eur={total} /></span>
      {count > 1 && unit != null && <span className="text-[10px] text-ink-400"><Money eur={unit} />/vnt.</span>}
    </span>
  );
}

function ItemCell({ item, linkToSkin = false }: { item: InventoryItem; linkToSkin?: boolean }) {
  const label = linkToSkin ? (
    <Link
      href={`/skin/${encodeURIComponent(item.hash)}`}
      className="line-clamp-1 font-medium text-ink-200 hover:text-brand-400"
    >
      {item.name}
    </Link>
  ) : (
    <span className="line-clamp-1 font-medium text-ink-200">{item.name}</span>
  );

  return (
    <div className="flex items-center gap-3">
      {item.icon && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.icon} alt="" loading="lazy" className="size-9 shrink-0 object-contain" />
      )}
      <div className="min-w-0">
        {label}
        <span className={`rar-${item.rarity.key} rar-text block text-[11px]`}>
          {item.rarity.label}
          {item.wear ? ` · ${wearShort(item.wear)}` : ""}
        </span>
      </div>
    </div>
  );
}
