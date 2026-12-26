/** The product's mark, in place of T3 Code's wordmark. */

import { alchemy } from "./runtime";

/** `null` with no product, so the caller draws T3's own mark. */
export const alchemyMark = alchemy.app && (
  <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium tracking-tight">
    {alchemy.app.icon ? (
      <img src={alchemy.app.icon} alt="" className="size-4 shrink-0 rounded-sm" />
    ) : null}
    <span className="truncate">{alchemy.app.name}</span>
  </span>
);

/** Where T3 Code draws its wordmark as an icon, such as beside the calls of its own tools. */
export const AlchemyIcon = ({ className }: { readonly className?: string | undefined }) =>
  alchemy.app?.icon ? <img src={alchemy.app.icon} alt="" className={className} /> : null;

/** T3 Code's trademark policy asks derivatives to state this prominently. */
export const alchemyNotice = alchemy.app && (
  <p data-alchemy-notice className="text-xs text-muted-foreground">
    {alchemy.app.notice}
  </p>
);
