/* Example OpenSheet plugin: text functions plus a command that changes the selection.
 * Install: Extensions › Plugin Manager › Install from File… and choose this file. */
OpenSheet.Plugins.register({
  id: 'example.text-tools',
  name: 'Text Tools',
  version: '1.0.0',
  description: 'Adds WORDCOUNT() and SLUG() worksheet functions and a "Proper Case Selection" command.',
  activate: function (api) {
    api.functions.define('WORDCOUNT', function (text) {
      const s = String(text === undefined || text === null ? '' : text).trim();
      return s ? s.split(/\s+/).length : 0;
    }, { description: 'Counts the words in a text.', category: 'Text', args: [{ name: 'text', description: 'The text to count words in' }] });

    api.functions.define('SLUG', function (text, sep) {
      const d = sep === undefined ? '-' : String(sep);
      return String(text === undefined || text === null ? '' : text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, d).replace(new RegExp('^' + d.replace(/\W/g, '\\$&') + '+|' + d.replace(/\W/g, '\\$&') + '+$', 'g'), '');
    }, { description: 'Turns a title into a URL-friendly slug.', category: 'Text', args: [{ name: 'text' }, { name: 'separator', optional: true }] });

    api.commands.register({
      id: 'example.properCase', label: 'Proper Case Selection', keywords: 'capitalize title case text',
      run: function (api) {
        const ref = api.workbook.selection();
        const rows = api.workbook.getValues(ref);
        api.workbook.tx('Proper Case', function () {
          const top = ref.split('!').pop().split(':')[0];
          const out = rows.map(function (row) {
            return row.map(function (v) { return typeof v === 'string' ? v.toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, function (m, a, b) { return a + b.toUpperCase(); }) : v; });
          });
          api.workbook.setValues(ref.split('!')[0] + '!' + top, out);
        });
        api.ui.announce('Changed ' + rows.length + ' row(s) to proper case');
      }
    });
    api.ribbon.addGroup({ label: 'Text Tools', items: [{ big: true, icon: 'fontColor', label: 'Proper Case', cmd: 'example.properCase' }] });
  }
});
