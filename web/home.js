// The server supplies section order and labels. Keep navigation and controls local.
const array = (value) => Array.isArray(value) ? value : [];
export const homeItems = (value) => array(value).filter((item) => item?.id != null || item?.key != null);

export function homeRows(layout, data, collections, continued, preferences) {
  const rows = [];
  const seen = new Set();
  for (const { source, title, preference } of layout) {
    if (seen.has(source) || (preference && preferences[preference] === false)) continue;
    seen.add(source);
    const add = (items, label = title, seeAll) => {
      if (Array.isArray(items) && items.length) rows.push({ source, title: label, items, seeAll });
    };
    switch (source) {
      case "continueWatching": add(continued); break;
      case "because":
        for (const group of array(data.because)) add(homeItems(group?.items), title.replaceAll("{title}", () => group?.because ?? ""));
        break;
      case "collections":
        for (const group of array(collections).filter(Boolean)) add(homeItems(group.items), title.replaceAll("{title}", () => group.name), "#/collection/" + group.id);
        break;
      default:
        add(homeItems(data[source]), title, ["movies", "shows", "history"].includes(source) ? "#/" + source : undefined);
    }
  }
  return rows;
}

export function featured(layout, data) {
  const seen = new Set();
  return layout.filter((row) => row.featured).flatMap(({ source }) => homeItems(data[source]))
    .filter((item) => item?.id != null && !seen.has(item.id) && seen.add(item.id)).slice(0, 12);
}
