import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {translateCatalog, glossaryFor} from '../src/catalog.js';

async function project(source, existing = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'everyword-catalog-'));
  await writeFile(join(directory, 'en.json'), JSON.stringify(source));
  for (const [locale, catalog] of Object.entries(existing)) await writeFile(join(directory, `${locale}.json`), JSON.stringify(catalog));
  return {directory, source: join(directory, 'en.json'), output: locale => join(directory, `${locale}.json`), read: async locale => JSON.parse(await readFile(join(directory, `${locale}.json`), 'utf8'))};
}

const entries = (...texts) => Object.fromEntries(texts.map(text => [text, text]));

test('translates only new keys, keeps valid translations, drops removed keys and keeps source order', async () => {
  const files = await project(entries('Save', 'Open {name}', ' × '), {es: {Save: 'Guardar', Removed: 'Eliminado', 'Open {name}': 'Abrir'}});
  const requests = [];
  const provider = {async translate(request) {
    requests.push(request);
    return request.segments.map(segment => ({id: segment.id, text: `${request.targetLocale}:${segment.source}`}));
  }};
  const report = await translateCatalog({source: files.source, locales: ['es', 'en', 'fr'], output: files.output, provider});
  // The stale "Abrir" lost its placeholder, so it is translated again; " × " has no letters.
  assert.deepEqual(requests.map(request => [request.targetLocale, request.segments.map(segment => segment.source)]).sort(),
    [['es', ['Open {name}']], ['fr', ['Save', 'Open {name}']]]);
  assert.deepEqual(Object.entries(await files.read('es')), [['Save', 'Guardar'], ['Open {name}', 'es:Open {name}'], [' × ', ' × ']]);
  assert.deepEqual(await files.read('fr'), {Save: 'fr:Save', 'Open {name}': 'fr:Open {name}', ' × ': ' × '});
  assert.equal(report.ready, true);
  assert.deepEqual(report.locales.map(({locale, reused, translated}) => [locale, reused, translated]), [['es', 1, 2], ['fr', 0, 3]]);
});

test('leaves unsafe translations out, reports them, and retries them on the next run', async () => {
  const files = await project(entries('Read the <0>terms</0>.', 'About 1,670 m', 'Printed Canyon posters'));
  let attempt = 0;
  const provider = {async translate({segments}) {
    attempt++;
    return segments.map(segment => ({id: segment.id, text: attempt === 1
      ? {'Read the <0>terms</0>.': 'Lee los términos.', 'About 1,670 m': 'Unos 1.680 m', 'Printed Canyon posters': 'Pósteres de Cañón Impreso'}[segment.source]
      : {'Read the <0>terms</0>.': 'Lee los <0>términos</0>.', 'About 1,670 m': 'Unos 1.670 m', 'Printed Canyon posters': 'Pósteres de Printed Canyon'}[segment.source]}));
  }};
  const glossaries = {'*': {'Printed Canyon': 'Printed Canyon'}};
  const first = await translateCatalog({source: files.source, locales: ['es'], output: files.output, provider, glossaries});
  assert.equal(first.ready, false);
  assert.deepEqual(first.locales[0].failures.map(failure => failure.status), ['rejected', 'rejected', 'rejected']);
  assert.deepEqual(await files.read('es'), {});
  const second = await translateCatalog({source: files.source, locales: ['es'], output: files.output, provider, glossaries});
  assert.equal(second.ready, true);
  assert.equal((await files.read('es'))['About 1,670 m'], 'Unos 1.670 m');
});

test('refuses ID-keyed catalogs, whose changed source text would keep a stale translation', async () => {
  const files = await project({'checkout.title': 'Checkout'});
  await assert.rejects(translateCatalog({source: files.source, locales: ['es'], output: files.output, provider: {translate: async () => []}}), /source text/);
});

test('locale glossaries extend and override the shared one', () => {
  const glossaries = {'*': {Strata: 'Strata', Poster: 'Poster'}, de: {Poster: 'Poster (de)'}, 'zh-CN': {Strata: '地层'}};
  assert.deepEqual(glossaryFor(glossaries, 'de'), {Strata: 'Strata', Poster: 'Poster (de)'});
  assert.deepEqual(glossaryFor(glossaries, 'zh-CN'), {Strata: '地层', Poster: 'Poster'});
});

test('each locale gets its own style note, which the provider receives', async () => {
  const files = await project(entries('Choose a file'));
  const styles = {};
  const provider = {async translate(request) {
    styles[request.targetLocale] = request.style;
    return request.segments.map(segment => ({id: segment.id, text: `${request.targetLocale} text`}));
  }};
  await translateCatalog({source: files.source, locales: ['de', 'fr', 'es'], output: files.output, provider,
    styles: {de: 'Address the reader with du.', fr: 'Address the reader with vous.'}});
  assert.deepEqual(styles, {de: 'Address the reader with du.', fr: 'Address the reader with vous.', es: undefined});
});

test('checks every locale before inference, and a failing locale stops the others before returning', async () => {
  const files = await project(entries('Save', 'Open'));
  let calls = 0;
  const idle = {async translate() { calls++; return []; }};
  await assert.rejects(translateCatalog({source: files.source, locales: ['es', 'de'], output: files.output, provider: idle, styles: {de: 'x'.repeat(501)}}), /style/);
  assert.equal(calls, 0);
  let release, spanishSettled = false;
  const gate = new Promise(resolve => { release = resolve; });
  const provider = {async translate({targetLocale, segments, signal}) {
    if (targetLocale === 'de') { release(); return segments.map(segment => ({id: segment.id, text: 'de text'})); }
    await gate;
    // Spanish waits on the model until the German failure aborts it.
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => { spanishSettled = true; reject(signal.reason); }, {once: true}));
  }};
  const onProgress = ({locale}) => { if (locale === 'de') throw new Error('progress sink failed'); };
  await assert.rejects(translateCatalog({source: files.source, locales: ['es', 'de'], output: files.output, provider, onProgress}), /progress sink failed/);
  assert.equal(spanishSettled, true);
  await assert.rejects(readFile(files.output('es')), {code: 'ENOENT'});
});

test('a message context wins over the global one, and inherited keys are not contexts', async () => {
  const files = await project(entries('Right', 'constructor', 'Save'));
  const seen = {};
  const provider = {async translate({segments}) {
    for (const segment of segments) seen[segment.source] = segment.context;
    return segments.map(segment => ({id: segment.id, text: `es ${segment.source}`}));
  }};
  await translateCatalog({source: files.source, locales: ['es'], output: files.output, provider, context: 'an app', contexts: {Right: 'the right-hand page margin', Save: ''}});
  assert.deepEqual(seen, {Right: 'the right-hand page margin', constructor: 'an app', Save: 'an app'});
  await assert.rejects(translateCatalog({source: files.source, locales: ['es'], output: files.output, provider, contexts: {Right: 3}}), /contexts must map/);
});

test('a kept translation that uses a word the style avoids is translated again', async () => {
  const files = await project(entries('Save your files', 'Open'), {de: {'Save your files': 'Speichern Sie Ihre Dateien', Open: 'Öffnen'}});
  const requests = [];
  const provider = {async translate(request) {
    requests.push(request);
    return request.segments.map(segment => ({id: segment.id, text: 'Speichere deine Dateien'}));
  }};
  await translateCatalog({source: files.source, locales: ['de'], output: files.output, provider, styles: {de: {note: 'Address the reader with du.', avoid: ['Sie', 'Ihre']}}});
  assert.deepEqual(requests.map(request => [request.style, request.avoid, request.segments.map(segment => segment.source)]), [['Address the reader with du.', ['Sie', 'Ihre'], ['Save your files']]]);
  assert.deepEqual(await files.read('de'), {'Save your files': 'Speichere deine Dateien', Open: 'Öffnen'});
});

test('a provider that ignores the avoid list cannot save an avoided word', async () => {
  const files = await project(entries('Save your files'));
  const provider = {async translate(request) {
    return request.segments.map(segment => ({id: segment.id, text: 'Speichern Sie Ihre Dateien'}));
  }};
  const report = await translateCatalog({source: files.source, locales: ['de'], output: files.output, provider, styles: {de: {note: 'du', avoid: ['Sie']}}});
  assert.equal(report.ready, false);
  assert.match(report.locales[0].failures[0].reason, /"Sie", which the style avoids/);
  assert.deepEqual(await files.read('de'), {});
});

test('a marker naming another catalog message uses that message\'s translation', async () => {
  const files = await project(entries('Go', 'Enter coordinates and select <1>Go</1>.', 'Open <0>Settings</0>'));
  const replies = {Go: 'Los', 'Enter coordinates and select <1>Go</1>.': 'Gib Koordinaten ein und wähle <1>Weiter</1>.', 'Open <0>Settings</0>': 'Öffne <0>Einstellungen</0>'};
  const provider = {async translate({segments}) { return segments.map(segment => ({id: segment.id, text: replies[segment.source]})); }};
  await translateCatalog({source: files.source, locales: ['de'], output: files.output, provider});
  assert.deepEqual(await files.read('de'), {Go: 'Los', 'Enter coordinates and select <1>Go</1>.': 'Gib Koordinaten ein und wähle <1>Los</1>.', 'Open <0>Settings</0>': 'Öffne <0>Einstellungen</0>'});
});

test('label alignment skips repeated marker numbers and keeps text that would fail validation', async () => {
  const translations = new Map([['Go', 'Los'], ['Save', 'Speichern'], ['Count', '{n}']]);
  const {alignLabels} = await import('../src/catalog.js');
  assert.equal(alignLabels('<0>Go</0> then <0>Save</0>', '<0>Weiter</0> dann <0>Sichern</0>', translations), '<0>Weiter</0> dann <0>Sichern</0>');
  assert.equal(alignLabels('Select <1>Count</1>.', 'Wähle <1>Anzahl</1>.', translations), 'Wähle <1>Anzahl</1>.');
  assert.equal(alignLabels('Select <1>Go</1>.', 'Wähle <1>Weiter</1>.', translations), 'Wähle <1>Los</1>.');
});

test('an exact glossary correction replaces a longer or differently cased cached translation', async () => {
  const files = await project(entries('Go', ' Save ', '  Open  ', 'Select <0>Go</0>'), {
    es: {Go: 'Ir ahora', ' Save ': ' guardar ', '  Open  ': '  Abrir  ', 'Select <0>Go</0>': 'Selecciona <0>Ir ahora</0>'},
  });
  const provider = {async translate() { assert.fail('no model call needed'); }};
  const options = {source: files.source, locales: ['es'], output: files.output, provider,
    glossaries: {es: {'=Go': 'Ir', '=Save': 'Guardar', '=Open': 'Abrir'}}};
  const result = await translateCatalog(options);
  assert.equal(result.ready, true);
  assert.equal(result.locales[0].reused, 2); // Open and the instruction, whose label is aligned on save.
  assert.deepEqual(await files.read('es'), {Go: 'Ir', ' Save ': ' Guardar ', '  Open  ': '  Abrir  ', 'Select <0>Go</0>': 'Selecciona <0>Ir</0>'});
  assert.equal((await translateCatalog(options)).locales[0].reused, 4);
});

test('new messages come with the most similar kept translations as examples', async () => {
  const files = await project(entries('Open the invoice template', 'Copy the invoice email', 'Close', 'Copy the invoice email template'),
    {es: {'Open the invoice template': 'Abrir la plantilla de factura', 'Copy the invoice email': 'Copiar el correo de factura', Close: 'Cerrar'}});
  let segments;
  const provider = {async translate(request) { segments = request.segments; return segments.map(({id}) => ({id, text: 'Copiar la plantilla de correo de factura'})); }};
  await translateCatalog({source: files.source, locales: ['es'], output: files.output, provider});
  assert.deepEqual(segments[0].references[0], {source: 'Copy the invoice email', text: 'Copiar el correo de factura'});
  assert.ok(!segments[0].references.some(({source}) => source === 'Close'));
  // A file of approved translations replaces the kept ones as examples.
  await writeFile(join(files.directory, 'approved-fr.json'), JSON.stringify({'Copy the invoice email': 'Copier l’e-mail de facture'}));
  await translateCatalog({source: files.source, locales: ['fr'], output: files.output, provider, examples: locale => join(files.directory, `approved-${locale}.json`)});
  assert.deepEqual(segments.find(({source}) => source === 'Copy the invoice email template').references, [{source: 'Copy the invoice email', text: 'Copier l’e-mail de facture'}]);
});

test('blank approved translations are not examples, and a missing file stops the run first', async () => {
  const files = await project(entries('Copy the invoice email template'));
  await writeFile(join(files.directory, 'approved-es.json'), JSON.stringify({'Copy the invoice email': '', 'Copy the invoice template': '  '}));
  let segments;
  const provider = {async translate(request) { segments = request.segments; return segments.map(({id}) => ({id, text: 'Copiar'})); }};
  const examples = locale => join(files.directory, `approved-${locale}.json`);
  await translateCatalog({source: files.source, locales: ['es'], output: files.output, provider, examples});
  assert.equal(segments[0].references, undefined);
  segments = undefined;
  await assert.rejects(translateCatalog({source: files.source, locales: ['fr'], output: files.output, provider, examples}), /ENOENT/);
  assert.equal(segments, undefined);
});
