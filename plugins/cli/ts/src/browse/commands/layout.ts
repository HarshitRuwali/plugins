import { BrowseError } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { Ctx } from "./ctx.ts";
import { register } from "./index.ts";
import { parse } from "./parse.ts";

export const CHECK_LAYOUT_MAX_ELEMENTS = 5000;
export const CHECK_LAYOUT_MAX_RESULTS = 10;

export type OverflowContainer = {
  tag: string;
  id: string | null;
  className: string | null;
  selector: string;
  overflowPx: number;
  width: number;
  right: number;
};

export type EmptySvg = {
  id: string | null;
  className: string | null;
  selector: string;
  width: number;
  height: number;
};

export type LayoutReport = {
  viewportWidth: number;
  scrollWidth: number;
  horizontalOverflowPx: number;
  overflowContainers: OverflowContainer[];
  emptySvgs: EmptySvg[];
  elementsScanned: number;
  truncated: boolean;
};

export const CHECK_LAYOUT_SCRIPT = `(maxElements, maxResults) => {
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const docEl = document.documentElement;
  const body = document.body;
  const scrollWidth = Math.max(
    docEl ? docEl.scrollWidth : 0,
    body ? body.scrollWidth : 0,
    viewportWidth
  );
  const horizontalOverflowPx = Math.max(0, Math.ceil(scrollWidth - viewportWidth));
  const describe = (el) => {
    const tag = (el.tagName || "").toLowerCase();
    const id = el.id ? String(el.id) : null;
    const rawClass = typeof el.className === "string" ? el.className : (el.getAttribute && el.getAttribute("class")) || "";
    const classes = rawClass.trim().split(/\\s+/).filter(Boolean).slice(0, 3);
    const className = classes.length > 0 ? classes.join(" ") : null;
    let selector = tag || "*";
    if (id) selector += "#" + id;
    else if (classes.length > 0) selector += "." + classes.join(".");
    return { tag, id, className, selector };
  };
  const isVisible = (el, style, rect) => {
    if (!style || style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return rect.width > 0 && rect.height > 0;
  };
  const GRAPHIC_SELECTOR = "path,circle,rect,line,polygon,polyline,ellipse,text,image,use,foreignObject";
  const overflowContainers = [];
  const emptySvgs = [];
  let overflowTruncated = false;
  let svgTruncated = false;
  let elementsTruncated = false;
  let elementsScanned = 0;
  const all = document.querySelectorAll("*");
  for (let i = 0; i < all.length; i += 1) {
    if (elementsScanned >= maxElements) {
      elementsTruncated = true;
      break;
    }
    elementsScanned += 1;
    const el = all[i];
    if (!el || el === docEl || el === body) continue;
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (!isVisible(el, style, rect)) continue;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "svg") {
      const graphics = el.querySelectorAll(GRAPHIC_SELECTOR);
      let hasInk = false;
      for (let g = 0; g < graphics.length; g += 1) {
        const gRect = graphics[g].getBoundingClientRect();
        if (gRect.width > 0 || gRect.height > 0) {
          hasInk = true;
          break;
        }
      }
      if (!hasInk) {
        if (emptySvgs.length < maxResults) {
          const info = describe(el);
          emptySvgs.push({
            id: info.id,
            className: info.className,
            selector: info.selector,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          });
        } else {
          svgTruncated = true;
        }
      }
    }
    const rightOverflow = Math.ceil(rect.right - viewportWidth);
    const scrollOverflow =
      style.overflowX !== "hidden" && style.overflowX !== "clip" && el.clientWidth > 0
        ? Math.ceil(el.scrollWidth - el.clientWidth)
        : 0;
    const overflowPx = Math.max(rightOverflow > 1 ? rightOverflow : 0, scrollOverflow > 1 ? scrollOverflow : 0);
    if (overflowPx > 1) {
      if (overflowContainers.length < maxResults) {
        const info = describe(el);
        overflowContainers.push({
          tag: info.tag,
          id: info.id,
          className: info.className,
          selector: info.selector,
          overflowPx,
          width: Math.round(rect.width),
          right: Math.round(rect.right),
        });
      } else {
        overflowTruncated = true;
      }
    }
  }
  return {
    viewportWidth: Math.round(viewportWidth),
    scrollWidth: Math.round(scrollWidth),
    horizontalOverflowPx,
    overflowContainers,
    emptySvgs,
    elementsScanned,
    truncated: elementsTruncated || overflowTruncated || svgTruncated,
  };
}`;

export function formatLayoutReport(report: LayoutReport): string {
  const lines: string[] = [
    `Layout: viewport ${report.viewportWidth}px, scrollWidth ${report.scrollWidth}px, horizontalOverflow ${report.horizontalOverflowPx}px (scanned ${report.elementsScanned}${report.truncated ? ", truncated" : ""})`,
  ];
  if (report.overflowContainers.length > 0) {
    lines.push(`Overflow containers (${report.overflowContainers.length}):`);
    for (const item of report.overflowContainers) {
      lines.push(`  - ${item.selector} (+${item.overflowPx}px, width ${item.width}px, right ${item.right}px)`);
    }
  }
  if (report.emptySvgs.length > 0) {
    lines.push(`Possibly empty SVGs (${report.emptySvgs.length}):`);
    for (const item of report.emptySvgs) {
      lines.push(`  - ${item.selector} (${item.width}x${item.height})`);
    }
  }
  if (report.horizontalOverflowPx === 0 && report.overflowContainers.length === 0 && report.emptySvgs.length === 0) {
    lines.push("No layout overflow or empty SVGs found.");
  }
  return lines.join("\n");
}

export async function cmdCheckLayout(ctx: Ctx, argv: string[]): Promise<Result> {
  parse(argv);
  const page = await ctx.state.page();
  const raw = await page.call(CHECK_LAYOUT_SCRIPT, [CHECK_LAYOUT_MAX_ELEMENTS, CHECK_LAYOUT_MAX_RESULTS], {
    frame: page.mainFrame,
    read: true,
  });
  if (raw === null || typeof raw !== "object") {
    throw new BrowseError("Could not read layout metrics from the page");
  }
  const report = raw as LayoutReport;
  return new Result(report, formatLayoutReport(report), true);
}

register("check-layout", cmdCheckLayout);
