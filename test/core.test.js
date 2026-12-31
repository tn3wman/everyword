import test from 'node:test';
import assert from 'node:assert/strict';
import {createEngine,validateTranslation,localeDirection,protectedTokens,replaceTerm,sameNumbers} from '../src/core.js';
import {catalogProvider,modelProvider,httpProvider,fallbackProvider} from '../src/providers.js';
const seg = (source,context='screen',id='a') => ({id,source,context});

test('preserves whitespace, interpolations, and numbers; context chooses meaning',async()=>{
  const engine=createEngine({provider:catalogProvider({es:{'Count {count}: 12':'Cantidad {count}: 12','billing\u0004Charge':'Cobrar','battery\u0004Charge':'Carga'}})});
  const results=await engine.translate([seg('  Count {count}: 12\n','screen','a'),seg('Charge','billing','b'),seg('Charge','battery','c')],{locale:'es'});
  assert.deepEqual(results.map(r=>r.text),['  Cantidad {count}: 12\n','Cobrar','Carga']);
  assert.ok(results.every(r=>r.status==='translated'&&!r.reviewed));
});

test('validation refuses placeholder, number, address, glossary and ICU corruption',()=>{
  for(const [source,target] of [['Hi {name}','Hola'],['Cost: 19','Costo: 20'],['See https://example.com','Ver https://other.com'],['Send to a@example.com','Enviar a b@example.com'],['%1$s items','%2$s elementos'],['{{user}} has ${count}','{{user}} tiene ${total}'],['{n, plural, one {item} other {items}}','artículos']]) assert.ok(validateTranslation(source,target));
  assert.ok(validateTranslation('Keep Everyword','Mantén otra marca',{glossary:{Everyword:'Everyword'}}));
  assert.equal(validateTranslation('Total: 12','المجموع: ١٢'),null);
  assert.equal(validateTranslation('Newspaper','Periódico',{glossary:{New:'Nuevo'}}),null);
});

test('never claims review; strict mode retains source until catalog approval',async()=>{
  const catalog={es:{Hello:{text:'Hola',reviewed:false}}};
  const engine=createEngine({provider:catalogProvider(catalog),requireReviewed:true});
  assert.equal((await engine.translate([seg('Hello')],{locale:'es'}))[0].status,'needs-review');
  catalog.es.Hello.reviewed=true;
  assert.equal((await engine.translate([seg('Hello')],{locale:'es'}))[0].text,'Hola');
});

test('missing, rejected and provider errors keep exact source and recover on retry',async()=>{
  let phase='missing';
  const engine=createEngine({provider:{async translate({segments}){
    if(phase==='error') throw new Error('secret detail');
    if(phase==='missing') return [];
    return segments.map(s=>({id:s.id,text:phase==='rejected'?'Changed {x}':'Hola {name}'}));
  }}});
  for(const expected of ['missing','rejected','error']){
    phase=expected;
    const [r]=await engine.translate([seg(' Hello {name} ')],{locale:'es'});
    assert.equal(r.status,expected);assert.equal(r.text,' Hello {name} ');assert.ok(!r.reason.includes('secret'));
  }
  phase='ok';assert.equal((await engine.translate([seg(' Hello {name} ')],{locale:'es'}))[0].text,' Hola {name} ');
});

test('deduplicates contextual text, batches requests and isolates caches by context and language',async()=>{
  const batches=[];
  const engine=createEngine({batchSize:2,provider:{async translate(r){batches.push(r);return r.segments.map(s=>({id:s.id,text:`${r.targetLocale} ${s.source}`}));}}});
  const input=[seg('One','a','1'),seg('One','a','2'),seg('One','b','3'),seg('Two','b','4')];
  await engine.translate(input,{locale:'es'});assert.deepEqual(batches.map(b=>b.segments.length),[2,1]);
  await engine.translate(input,{locale:'es'});assert.equal(batches.length,2);
  await engine.translate(input,{locale:'fr'});assert.equal(batches.length,4);
  engine.setPolicy({requireReviewed:true});
  const out=await engine.translate(input,{locale:'es'});assert.ok(out.every(r=>r.status==='needs-review'));
});

test('invalid provider IDs fail closed, input IDs must be unique, source language needs no provider',async()=>{
  const engine=createEngine({provider:{async translate(){return [{id:'s0',text:'Hola'},{id:'s0',text:'Duplicada'}];}}});
  assert.equal((await engine.translate([seg('Hello')],{locale:'es'}))[0].status,'error');
  await assert.rejects(engine.translate([seg('One'),seg('Two')],{locale:'es'}),TypeError);
  await assert.rejects(engine.translate([seg('Hello')],{locale:'invalid_locale'}),RangeError);
  assert.equal((await engine.translate([seg('Hello')],{locale:'en'}))[0].status,'source');
});

test('aborted results cannot populate cache, cache policy change invalidates in-flight writes',async()=>{
  let finish;let calls=0;
  const engine=createEngine({provider:{translate({segments}){calls++;return new Promise(resolve=>finish=()=>resolve(segments.map(s=>({id:s.id,text:'Hola'}))));}}});
  const controller=new AbortController();
  const pending=engine.translate([seg('Hello')],{locale:'es',signal:controller.signal});
  controller.abort();finish();await assert.rejects(pending,{name:'AbortError'});
  const next=engine.translate([seg('Hello')],{locale:'es'});finish();await next;assert.equal(calls,2);
  engine.clearCache();
  const old=engine.translate([seg('Hello')],{locale:'es'});engine.setPolicy({requireReviewed:true});finish();await old;
  const latest=engine.translate([seg('Hello')],{locale:'es'});finish();assert.equal((await latest)[0].status,'needs-review');
});

test('model provider sends context and strips provider review assertions',async()=>{
  let sent;
  const provider=modelProvider({model:'local-model',fetch:async(url,request)=>{
    sent={url,request};return Response.json({choices:[{message:{content:JSON.stringify({translations:[{id:'a',text:'Hola',reviewed:true}]})}}]});
  }});
  const output=await provider.translate({sourceLocale:'en',targetLocale:'es',segments:[seg('Hello')],glossary:{}});
  assert.equal(output[0].reviewed,false);
  assert.match(sent.url,/127.0.0.1:11434\/v1\/chat\/completions/);
  const body=JSON.parse(sent.request.body);assert.equal(JSON.parse(body.messages[1].content).segments[0].context,'screen');
});

test('HTTP and fallback providers translate only unresolved entries',async()=>{
  const request={targetLocale:'es',sourceLocale:'en',segments:[seg('Hello','screen','a'),seg('Bye','screen','b')]};
  const fallback=fallbackProvider(catalogProvider({es:{Hello:'Hola'}}),httpProvider({fetch:async(url,opts)=>{
    const r=JSON.parse(opts.body);assert.equal(r.segments.length,1);return Response.json({translations:[{id:'b',text:'Adiós'}]});
  }}));
  assert.deepEqual((await fallback.translate(request)).map(r=>r.text),['Hola','Adiós']);
  assert.equal(localeDirection('ar'),'rtl');assert.equal(localeDirection('en'),'ltr');
});

test('HTTP provider opts into cache-only requests without changing default bodies',async()=>{
  const bodies=[];
  const fetch=async(url,options)=>{bodies.push(JSON.parse(options.body));return Response.json({translations:[]});};
  const input={targetLocale:'es',sourceLocale:'en',segments:[seg('Hello')],glossary:{}};
  await httpProvider({fetch}).translate(input);
  await httpProvider({fetch,cacheOnly:true}).translate(input);
  assert.equal(Object.hasOwn(bodies[0],'cacheOnly'),false);assert.equal(bodies[1].cacheOnly,true);
});

test('plain-text translation cannot introduce markup or rewrite an HTML message body',()=>{
  assert.ok(validateTranslation('Hello','<img src=x onerror=alert(1)>Hola'));
  assert.ok(validateTranslation('<p>Hello</p>','<p>Hola</p>'));
  assert.equal(validateTranslation('Use a < b in the formula','Usa a < b en la fórmula'),null);
});

test('numbered rich-text markers are protected and must stay balanced', () => {
  assert.equal(validateTranslation('Read the <0>terms</0> and <1/>.', 'Lee <1/> y los <0>términos</0>.'), null);
  assert.ok(validateTranslation('Read the <0>terms</0>.', 'Lee los términos.'));
  assert.ok(validateTranslation('Read the <0>terms</0>.', 'Lee los </0>términos<0>.'));
  assert.ok(validateTranslation('<0>A</0> <1>B</1>', '<0>A <1>B</0></1>'));
});

test('numbers compare across scripts, grouping and decimal separators', () => {
  for (const [source, text] of [
    ['About 1,670 m', 'Etwa 1.670 m'], ['About 1,670 m', '约1670米'], ['0.12 to 0.16 mm', '0,12 bis 0,16 mm'],
    ['522,427 acres', '5,22,427 एकड़'], ['Height 8,726 feet', 'ऊंचाई ८,७२६ फीट'], ['1 670 m', '1 670 m'],
  ]) assert.equal(validateTranslation(source, text), null, `${source} -> ${text}`);
  for (const [source, text] of [['About 1,670 m', 'Etwa 1.680 m'], ['18 × 24 inches', '18 × 42 Zoll'], ['Height 8,726', 'ऊंचाई ८,७२७']]) {
    assert.ok(validateTranslation(source, text), `${source} -> ${text}`);
  }
});

test('glossary source terms match whole words case-sensitively', () => {
  const glossary = {Contours: 'Contours'};
  assert.ok(validateTranslation('Choose Contours', 'Elige Curvas', {glossary}));
  assert.equal(validateTranslation('Trace the contours', 'Traza las curvas', {glossary}), null);
  assert.equal(validateTranslation('Choose Contours', 'Elige contours', {glossary}), null);
});

test('glossary terms match inside scripts written without spaces', () => {
  assert.equal(validateTranslation('On the Strata poster', '在展示地层的海报上', {glossary: {Strata: '地层'}}), null);
  assert.equal(validateTranslation('Printed Canyon uses it', 'Printed Canyon使用它', {glossary: {'Printed Canyon': 'Printed Canyon'}}), null);
  assert.ok(validateTranslation('Choose Strata', 'Choose Stratagem', {glossary: {Strata: 'Strata'}}));
  assert.equal(validateTranslation('A (B) C', 'x (B) y', {glossary: {'(B)': '(B)'}}), null);
});

test('glossary terms may contain regular expression punctuation', () => {
  assert.equal(validateTranslation('A 3D Terrain Model.', 'Ein 3D-Geländemodell.', {glossary: {'3D Terrain Model': '3D-Geländemodell'}}), null);
  assert.equal(validateTranslation('Use a/b now', 'Usa a/b ya', {glossary: {'a/b': 'a/b'}}), null);
});

test('dates may write a named month as its number', () => {
  assert.equal(validateTranslation('Founded on April 12, 1929.', '成立于1929年4月12日。', {sourceLocale: 'en'}), null);
  assert.ok(validateTranslation('Founded on April 12, 1929.', '成立于1929年4月12日。'));
  assert.ok(validateTranslation('Founded on April 12, 1929.', '成立于1929年5月12日。'));
  assert.ok(validateTranslation('Founded in 1929.', '成立于1929年4月。'));
});

test('number words in an English source may become digits, and a zero price may become a word', () => {
  const en = {sourceLocale: 'en'};
  assert.equal(sameNumbers("Eight of the world's fourteen peaks above 8,000 meters", '全球14座海拔超过8,000米的山峰中有8座', en), true);
  assert.equal(sameNumbers('built in the fifteenth century', '建于15世纪', en), true);
  assert.equal(sameNumbers('the fiftieth race', 'der 50. Lauf', en), true);
  assert.equal(sameNumbers('built in the fifteenth century', '建于16世纪', en), false);
  assert.equal(sameNumbers('Download for $0, then print it', 'Lade sie kostenlos herunter', en), true);
  assert.equal(sameNumbers('Up to 30 km for $0', 'Bis zu 30 km kostenlos', en), true);
  assert.equal(sameNumbers('Up to 30 km for $0', 'Bis zu km kostenlos', en), false);
  assert.equal(sameNumbers('Wait 0 seconds', 'Warte Sekunden', en), false);
  assert.equal(sameNumbers('You may print it', 'Du kannst es im 5. Monat drucken', en), false);
  // Parts of a compound number are not its value.
  assert.equal(sameNumbers('one hundred peaks above 8,000 meters', '海拔8,000米以上的1座山峰', en), false);
  assert.equal(sameNumbers('twenty-one peaks', '20座山峰', en), false);
  assert.equal(sameNumbers('twenty one peaks', '1座山峰', en), false);
  assert.equal(sameNumbers('one hundred and one peaks', '1座山峰', en), false);
  assert.equal(sameNumbers('twenty\u2011one peaks', '20座山峰', en), false);
  assert.equal(sameNumbers('Set the scale to one point five', '将比例设置为1', en), false);
  assert.equal(sameNumbers('twenty point five', '20', en), false);
  assert.equal(sameNumbers('two oh five', '2', en), false);
  // Only an English source has English number words: French "four" is an oven.
  assert.equal(sameNumbers('Four', '4', {sourceLocale: 'fr'}), false);
  assert.equal(sameNumbers('Four', '4'), false);
  assert.equal(sameNumbers('four peaks', '4 picos', {sourceLocale: 'en-GB'}), true);
});

test('a percent sign before a word is not a printf placeholder', () => {
  assert.deepEqual(protectedTokens('10 to 15% infill and 98% of the state'), []);
  assert.deepEqual(protectedTokens('Saved %d files to %s'), ['%d', '%s']);
  assert.deepEqual(protectedTokens('Count: % d'), ['% d']);
  assert.match(validateTranslation('Count: % d', 'Anzahl: d'), /placeholder|token/i);
  assert.match(validateTranslation('Count: % d', 'Anzahl: % s'), /placeholder|token/i);
});

test('a century may be written as a Roman numeral, and a URL keeps its attached punctuation', () => {
  const en = {sourceLocale: 'en'};
  assert.equal(sameNumbers('dug in the 17th century', 'excavado en el siglo XVII', en), true);
  assert.equal(sameNumbers("Barcelona's 19th-century extension", 'extension du XIXe siècle de Barcelone', en), true);
  assert.equal(sameNumbers('dug in the 17th century', 'excavado en el siglo XVIII', en), false);
  assert.equal(sameNumbers('dug in the 17th century', 'excavado en el siglo XVII', {sourceLocale: 'fr'}), false);
  // A URL keeps the punctuation attached to it, so moving that punctuation fails safe.
  assert.deepEqual(protectedTokens('Stripe (https://stripe.com/privacy); Mapbox https://mapbox.com/a'), ['https://mapbox.com/a', 'https://stripe.com/privacy);']);
  assert.equal(validateTranslation('Read https://stripe.com/privacy then go.', 'Lies https://stripe.com/privacy und geh.'), null);
  assert.ok(validateTranslation('Read (https://stripe.com/privacy); then go.', 'Lies (https://stripe.com/privacy) und geh.'));
  assert.ok(validateTranslation('Read (https://stripe.com/privacy); then go.', '阅读（https://stripe.com/privacy）；然后走。'));
});

test('review reproductions: URL parentheses, full-width paths, repeated centuries and fractions', () => {
  const en = {sourceLocale: 'en'};
  assert.ok(validateTranslation('See https://en.wikipedia.org/wiki/Paris_(mythology)', 'Voir https://en.wikipedia.org/wiki/Paris_(mythology'));
  assert.equal(validateTranslation('See https://en.wikipedia.org/wiki/Paris_(mythology) now', 'Voir https://en.wikipedia.org/wiki/Paris_(mythology) maintenant'), null);
  assert.ok(validateTranslation('Open https://example.com/ＡＢＣ now', 'Öffne https://example.com/ＤＥＦ jetzt'));
  assert.equal(sameNumbers('The 17th century followed the 17th century.', 'El siglo XVII.', en), false);
  assert.equal(sameNumbers('The 17th century followed the 17th century.', 'El siglo XVII siguió al siglo XVII.', en), true);
  assert.equal(sameNumbers('Wait one and a third days.', 'Warte 3 Tage.', en), false);
  assert.equal(sameNumbers('two and a fifth', '5', en), false);
  assert.equal(sameNumbers('three fifths of the area', '3 der Fläche', en), false);
  assert.equal(sameNumbers('Wait five seconds.', 'Warte 5 Sekunden.', en), true);
  assert.equal(sameNumbers('Take one a day.', 'Nimm 1 täglich.', en), true);
  assert.equal(sameNumbers('Add a third layer.', 'Füge eine 3 Schicht hinzu.', en), false);
  assert.ok(validateTranslation('Open https://example.com/search?q=(a(b)) now', 'Öffne https://example.com/search?q=(c(d)) jetzt'));
  assert.equal(validateTranslation('Open https://example.com/search?q=(a(b)) now', 'Öffne https://example.com/search?q=(a(b)) jetzt'), null);
});

test('a glossary term is replaced outside URLs and placeholders only', () => {
  assert.equal(replaceTerm('Wähle Ridgeline unter https://example.com/Ridgeline.', 'Ridgeline', 'Kammlinie'), 'Wähle Kammlinie unter https://example.com/Ridgeline.');
  assert.equal(replaceTerm('{Ridgeline} and Ridgeline', 'Ridgeline', 'X'), '{Ridgeline} and X');
});

test('a URL change hidden behind full-width punctuation, a tab or an uppercase scheme is caught', () => {
  assert.ok(validateTranslation('Open https://trusted.example now', 'Öffne https://trusted.example／@evil.example jetzt'));
  assert.ok(validateTranslation('Open HTTPS://example.com now', 'Öffne HTTPS://evil.example jetzt'));
  assert.equal(validateTranslation('Open HTTPS://example.com now', 'Öffne HTTPS://example.com jetzt'), null);
  assert.equal(replaceTerm('https://example.com/a。Ridgeline', 'Ridgeline', 'Kammlinie'), 'https://example.com/a。Ridgeline');
  assert.ok(validateTranslation('Open https://trusted.example now', 'Öffne https://trusted.example\t@evil.example jetzt'));
  assert.ok(validateTranslation('Open https://trusted.example now', 'Öffne https:evil.example/?https://trusted.example jetzt'));
  assert.ok(validateTranslation('Open https://example.com/時々 now', 'Öffne https://example.com/時 jetzt'));
  assert.ok(validateTranslation('Open https://example.com/path now', 'Öffne https://example.com/path／ jetzt'));
});

test('an exact-message glossary term applies to that whole message only', () => {
  const glossary = {'=Go': 'Los'};
  assert.match(validateTranslation('Go', 'Gehen', {glossary}), /glossary term "=Go"/);
  assert.equal(validateTranslation('Go', 'Los', {glossary}), null);
  assert.equal(validateTranslation('Go to the studio', 'Geh ins Studio', {glossary}), null);
});

test('the engine answers an exact-message term itself and hides exact terms from providers', async () => {
  const requests = [];
  const provider = {async translate(request) {
    requests.push(request);
    return request.segments.map(segment => ({id: segment.id, text: segment.source === 'Go to the studio' ? 'Geh ins Studio' : 'x'}));
  }};
  const engine = createEngine({provider, glossary: {'=Go': 'Los', Studio: 'Studio'}, cacheSize: 0});
  const results = await engine.translate([{id: 'a', source: 'Go'}, {id: 'b', source: 'Go to the studio'}, {id: 'c', source: ' Go '}], {locale: 'de'});
  assert.deepEqual(results.map(result => [result.text, result.status]), [['Los', 'translated'], ['Geh ins Studio', 'translated'], [' Los ', 'translated']]);
  assert.deepEqual(requests.map(request => [request.glossary, request.segments.map(segment => segment.source)]), [[{Studio: 'Studio'}, ['Go to the studio']]]);
});

test('an exact-message term is validated and respects the review gate', async () => {
  const provider = {async translate() { throw new Error('not called'); }};
  const strict = createEngine({provider, glossary: {'=Go': 'Los'}, requireReviewed: true, cacheSize: 0});
  const [review] = await strict.translate([{id: 'a', source: 'Go'}], {locale: 'de'});
  assert.deepEqual([review.text, review.status, review.candidate], ['Go', 'needs-review', 'Los']);
  const loose = createEngine({provider, glossary: {'=Hello {name}': 'Hallo'}, cacheSize: 0});
  const [rejected] = await loose.translate([{id: 'b', source: 'Hello {name}'}], {locale: 'de'});
  assert.deepEqual([rejected.text, rejected.status], ['Hello {name}', 'rejected']);
});

test('a combining mark belongs to its word in Indic scripts', async () => {
  const {hasTerm} = await import('../src/core.js');
  assert.equal(hasTerm('कागज पर छापें', 'गज'), false);
  assert.equal(hasTerm('50 गज लंबा', 'गज'), true);
  assert.equal(hasTerm('रेखाओं की अपारदर्शिता', 'अपारदर्शिता'), true);
});

test('decomposed kana voicing marks keep Japanese unspaced', async () => {
  const {hasTerm} = await import('../src/core.js');
  assert.equal(hasTerm('サイズ変更', '変更'), true);
  assert.equal(hasTerm('サイズ変更', '変更'), true);
});

test('different examples are different cache entries, whatever the order of their properties', async () => {
  let calls = 0;
  const engine = createEngine({provider: {async translate({segments}) { calls++; return segments.map(({id}) => ({id, text: 'Copiar'})); }}});
  const ask = references => engine.translate([{id: 'a', source: 'Copy the letter', ...(references ? {references} : {})}], {locale: 'es'});
  await ask(); await ask([]);
  assert.equal(calls, 1);
  await ask([{source: 'Copy', text: 'Copiar'}]); await ask([{text: 'Copiar', source: 'Copy'}]);
  assert.equal(calls, 2);
  await assert.rejects(ask([{source: 'Copy', text: ' '}]), /references/);
});

test('counters, clock times and quarters written the way a language writes them keep their number', () => {
  const en = {sourceLocale: 'en'}, same = (source, text) => sameNumbers(source, text, en);
  for (const [source, text] of [
    ['A one-page sheet. Each covers one deliverable.', '1ページの検収書。いずれも1つの納品物を対象とし、1回で済みます。'],
    ['A fixed price per round.', '修正1回ごとの固定料金'],
    ['Judge one version at a time, at round four.', '4回目では、1バージョンずつ判断します。'],
    ['Both approvers decide.', '2人の承認者が決定します。'],
    ['Approved by email, 28 March, 4:12pm', 'Per E-Mail freigegeben, 28. März, 16:12 Uhr'],
    ['Approve by 2 pm Thursday', 'Donnerstag bis 14 Uhr freigeben'],
    ['Open from 9am to 6pm', 'Ouvert de 9 h à 18 h'],
    ['Reply by noon', 'दोपहर 12 बजे तक जवाब दें'],
    ['the Q3 report, draft 2', 'el informe del tercer trimestre, borrador 2'],
    ['1:02:03 pm', '13:02:03'], ['12:00:00 am', '00:00:00'], ['Midnight is 12am', '午前0時'],
    ['Open from 9:00am to 6:00pm', 'Geöffnet von 09:00 bis 18:00 Uhr'],
    ['28 April, 4:12pm', '4月28日、16:12'], ['Two items by 2 pm', '2 Artikel bis 14 Uhr'],
    ['Meet at 2 pm in room 14', 'Treffen um 2 pm in Raum 14'],
    ['Free ($0) until 12am', 'Kostenlos bis 0 Uhr'], ['Open from 04am to 04pm', 'Geöffnet von 04 Uhr bis 16 Uhr'],
    ['Approve by 2 pm', 'Bis 14:00 Uhr freigeben'], ['Approve by 2:00pm', 'Bis 14 Uhr freigeben'],
    ['Noon Monday and noon Tuesday', 'Montag 12 Uhr und Dienstag 12:00 Uhr'],
    ['Closes at 12:00am', 'Schließt um 0:00 Uhr'], ['Open until 12am', '0:00まで営業'], ['Open 9:00am to 12:00am', '9:00〜0:00'],
    ['Approve by 2 pm, reset at 00:30', 'Bis 2 pm freigeben, Reset um 00:30'],
    ['2026-09-15, 9:00am to 5:00pm', '15/09/2026, 9:00 – 17:00'], ['09/15, 9am to 5pm', '15/09, 9 – 17 h'],
    ['Approve by 4:12pm', '오후 04:12까지 승인'], ['Open 9:00am to 6:00pm', '오전 09:00 ~ 오후 06:00'],
    ['Open 9am-5pm', 'Geöffnet 9-17 Uhr'], ['Office hours: 9 a.m.-5 p.m.', 'Öffnungszeiten: 9:00-17:00 Uhr'],
    ['A fixed price per round, and zero hidden fees.', '修正1回ごとの固定料金で、隠れた費用は一切ありません。'],
    ['First and foremost, a single workspace.', '何よりもまず、1つのワークスペース。'],
    ['A fixed price per round. Over five thousand teams use it.', '1回ごとの固定料金。数千のチームが利用しています。'],
    ['Take one a day.', '1日1回'], ['A second follow-up and a new draft', '2回目のフォローアップと新しい案'], ['Just a second.', '1秒待ってください。'], ['the Q3 report, version 3', 'der Q3-Bericht, Version 3'],
    ['A five-minute call', 'Ein 5-minütiger Anruf'], ['A second follow-up', '2回目のフォローアップ'],
  ]) assert.equal(same(source, text), true, text);
  for (const [source, text] of [
    ['A fixed price per round.', '修正2回ごとの固定料金'],
    ['A fixed price per round.', 'Ein Festpreis für 1 Runde'],
    ['Approve by 2 pm Thursday', 'Donnerstag bis 15 Uhr freigeben'],
    ['Approve by 2 pm, version 2', 'Bis 14 Uhr freigeben'],
    ['Reply by 3 am', 'Antworten Sie bis 15 Uhr'],
    ['the Q3 report, version 3', 'el informe del tercer trimestre'],
    ['twenty-one pages, each with a note', '20ページ、それぞれにメモ付き'],
    ['twenty-one pages, each with a note', '1ページ、それぞれにメモ付き'],
    ['1:02:03 pm', '1:14:03'], ['Costs $3 pm', 'Kostet 15 €'], ['If I pay $12 am I covered?', 'Wenn ich 0 € zahle?'],
    ['Wait one and a half hours.', 'Warte 1 Stunde.'], ['Two and a half days', '2日'], ['One and a half million users', '1 Nutzer'],
    ['Wait a few minutes.', '1分待ってください。'], ['Takes a couple of minutes.', '1分かかります。'], ['Wait an hour and a half.', '1時間待つ。'],
    ['Wait half of an hour.', '1時間待つ。'], ['Takes a quarter of an hour.', '1時間かかります。'],
    ['Wait half a second.', '1秒待つ。'], ['Takes a quarter of a second.', '1秒かかります。'], ['Under a second on mobile.', 'Unter 2 Sekunden auf Mobilgeräten.'],
    ['Wait a second.', 'Warte 2 Sekunden.'], ['Just a second.', '2秒待ってください。'],
    ['Wait half an hour.', '1時間待つ。'], ['Takes half a minute', '1分かかります'],
    ['the Q3 report, version 3', 'der Q3-Bericht'], ['Q2 launch with 2 tiers', 'Q2-Start mit Tarifen'],
    ['1:00:30 pm', '13:30'], ['12:00:45 am', '00:45'], ['25pm wavelength', '13pm Wellenlänge'], ['v4pm build', 'v16 Build'], ['Lunch at 12pm', 'Mittag um 0 Uhr'],
    ['Add a third layer.', '3層を追加する'], ['An eighth of a teaspoon', '小さじ8杯'],
    ['A hundred peaks above 8,000 meters', '海拔8,000米以上的1座山峰'], ['A half hour', '1時間'],
    ['Judge one version at a time, at round four.', '4回目では、4バージョンずつ判断します。'],
    ['Two admins, five members', '5人の管理者、5人のメンバー'], ['Four rounds.', '4回、$4'],
  ]) assert.equal(same(source, text), false, text);
});

test('a required Latin term may carry an attached particle or a plural s, but not other letters', () => {
  const check = (text, glossary = {PDF: 'PDF'}) => validateTranslation('Image and PDF feedback', text, {glossary, preserveNumbers: false});
  for (const text of ['ملاحظات على الصور وPDF', '이미지와 PDF의 피드백', 'Feedback zu Bildern und PDFs']) assert.equal(check(text), null, text);
  assert.match(check('Feedback zu Bildern und PDFX'), /glossary term/);
  for (const text of ['MP3의 피드백', 'وMP3', 'MP3s']) assert.equal(check(text, {PDF: 'MP3'}), null, text);
  assert.match(check('MP34', {PDF: 'MP3'}), /glossary term/);
  assert.equal(replaceTerm('Cafe\u0301', 'Cafe', 'Kaffee'), 'Cafe\u0301');
  assert.match(check('cafe\u0301PDF'), /glossary term/);
  assert.match(check('Feedback zu Ratisfys', {PDF: 'Ratisfy'}), /glossary term/);
});

test('the number check stays fast on long counted text', () => {
  const started = performance.now();
  sameNumbers('A note, both items. '.repeat(1000), '2個'.repeat(40000) + '1個'.repeat(40000), {sourceLocale: 'en'});
  assert.ok(performance.now() - started < 1000);
});

test('only an unchanged name that is possessive in the source may take a genitive s',()=>{
  const glossary={Ubuntu:'Ubuntu',Naïveté:'Naïveté',Ridgeline:'Хребет',Harbor:'Hafen',company:'Firma',go:'go',Убунту:'Убунту','Союз-2':'Союз-2','Союз TV':'Союз TV','Windows 11':'Windows 11','Civilization Ⅵ':'Civilization Ⅵ','Quick Assist':'Quick Assist','Cafe\u0301':'Cafe\u0301'};
  for(const [source,text,valid] of [
    ['Ubuntu’s own remote desktop','Ubuntus eigener Remote Desktop',true],
    ["Ubuntu's own remote desktop",'Ubuntus eigener Remote Desktop',true],
    ['Naïveté’s settings','Naïvetés Einstellungen',true],
    ['Quick Assist’s window','Quick Assists Fenster',true],
    ['Cafe\u0301’s settings','Cafe\u0301s Einstellungen',true],
    ['Ubuntu’s own remote desktop','Ubuntustudio',false],
    ['Ubuntu’s own remote desktop','Der eigene Remote Desktop',false],
    ['Install Ubuntu','Ubuntus installieren',false],
    ['Ridgeline’s settings','Настройки Хребетs',false],
    ['Harbor’s settings','Hafens Einstellungen',false],
    ['The company’s name','Name der Firmas',false],
    ['The go’s menu','Menü des gos',false],
    ['Убунту’s settings','Убунтуs Einstellungen',false],
    ['Союз-2’s launch','Союз-2s Start',false],
    ['Союз TV’s launch','Союз TVs Start',false],
    ['Windows 11’s settings','Windows 11s Einstellungen',false],
    ['Civilization Ⅵ’s settings','Civilization Ⅵs Einstellungen',false],
  ]) assert.equal(validateTranslation(source,text,{glossary})===null,valid,`${source} → ${text}`);
});
