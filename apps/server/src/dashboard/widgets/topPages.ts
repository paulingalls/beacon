export function topPagesWidgetScript(containerId: string): string {
  const id = JSON.stringify(containerId);
  return `(function () {
  window.Beacon.registerWidget(async function (Beacon) {
    var el = document.getElementById(${id});
    if (!el) { return; }
    el.innerHTML = '<p class="beacon-loading">Loading…</p>';
    try {
      var result = await Beacon.getJson(Beacon.queryUrl('/aggregate', { metric: 'count', group_by: 'page' }));
      var list = result.groups.slice(0, 20);

      if (list.length === 0) {
        el.innerHTML = '<p class="beacon-empty">No page events for the selected range.</p>';
        return;
      }
      var body = list.map(function (r) {
        return '<tr><td>' + Beacon.esc(r.key) + '</td><td>' + r.value + '</td><td>' + r.unique_visitors + '</td></tr>';
      }).join('');
      el.innerHTML = '<table class="beacon-table"><thead><tr><th>Page</th><th>Views</th>' +
        '<th>Unique Visitors</th></tr></thead><tbody>' + body + '</tbody></table>';
    } catch (e) {
      el.innerHTML = '<p class="beacon-error">Failed to load top pages.</p>';
      console.error('[beacon-dashboard] top-pages failed', e);
    }
  });
})();`;
}
