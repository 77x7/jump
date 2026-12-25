import { useFavicon } from "./favicons";
import { CornerDownLeftIcon, GlobeIcon, PinIcon, SearchIcon } from "./icons";
import type { SearchResult } from "./paletteSearch";

function historyHostname(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function PageFavicon({ url, className }: { url: string; className: string }) {
  const icon = useFavicon(url);
  return icon ? <img className={className} src={icon} alt="" /> : <GlobeIcon size={16} />;
}

export function PaletteAction({
  result,
  id,
  setSize,
  index,
  isSelected,
  onClick,
  onMouseEnter,
}: {
  result: Exclude<SearchResult, { kind: "tab" }>;
  id?: string;
  setSize?: number;
  index: number;
  isSelected: boolean;
  onClick?: () => void;
  onMouseEnter?: () => void;
}) {
  const isBang = result.kind === "bang";
  const isUrl = result.kind === "url";
  const isHistory = result.kind === "history";
  const isVisited = result.kind === "visited";
  const isPinned = result.kind === "pinned";
  const isBookmark = result.kind === "bookmark";
  const title = isPinned ? result.tab.title
    : isBookmark ? result.bookmark.title
    : isBang || isUrl || isHistory
      ? (isBang || isHistory ? result.query : result.url)
      : isVisited ? result.item.title : result.query;
  const domain = isPinned ? result.tab.hostname || historyHostname(result.tab.url)
    : isBookmark ? historyHostname(result.bookmark.url)
    : isBang ? `${result.label} (!${result.bang})`
    : isUrl ? "Open URL"
    : isHistory ? "Recent search"
    : isVisited ? historyHostname(result.item.url)
    : "Search on Web";
  const actionLabel = isBookmark ? "Open Bookmark" : isPinned || isBang || isUrl || isVisited ? "Open Tab" : isHistory ? "Search again" : "Search";

  return (
    <div
      id={id}
      aria-setsize={setSize}
      aria-posinset={index + 1}
      data-index={index}
      className={`list-row palette-action-row ${isSelected ? "selected" : ""}`}
      role="option"
      aria-selected={isSelected}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
    >
      <div className="list-row-left">
        {isPinned ? (
          <span className="tab-favicon-wrapper">
            <PageFavicon url={result.tab.url} className="item-icon tab-favicon" />
          </span>
        ) : (
          <span className="action-icon-badge">
            {isBang || isUrl ? <GlobeIcon size={16} />
              : isBookmark ? <PageFavicon url={result.bookmark.url} className="history-favicon" />
              : isVisited ? <PageFavicon url={result.item.url} className="history-favicon" />
              : <SearchIcon size={16} />}
          </span>
        )}
        <div className="row-content">
          <span className="row-title">{title}</span>
          {isPinned && <PinIcon className="tab-pinned-icon" size={12} />}
          <span className="row-domain">{domain}</span>
        </div>
      </div>

      <div className={`list-row-action ${isSelected ? "selected" : ""}`}>
        <span className="action-text">{actionLabel}</span>
        {isSelected ? (
          <span className="action-arrow-badge"><CornerDownLeftIcon size={13} /></span>
        ) : null}
      </div>
    </div>
  );
}
