/**
 * Render checks for the site half of verse mentions (no Next build needed):
 *   npx tsx scripts/bible/render.selftest.tsx [outDir]
 * Optional outDir receives static HTML (blog sample) for a browser check.
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownLink } from '@/components/bible/MarkdownLink';
import { BibleHead } from '@/components/bible/BibleHead';
import sitemap from '@/app/sitemap';

let failed = 0;
function check(name: string, ok: boolean, extra = '') {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}

const md = [
    'See [Matthew 12:13](/bible/Matt/12#v13) and [verses 23-25](/bible/Matt/6#v23-25), then [Romans 8](/bible/Rom/8).',
    'Missing in WEB: [Acts 8:37](/bible/Acts/8#v37).',
    'Bad: [nope](/bible/Fake/1#v1), [too far](/bible/Matt/12#v999), [bad shape](/bible/Matt/6/), [chap](/bible/Matt/99).',
    'Normal: [site](/about), [ext](https://example.com).',
].join('\n\n');

const html = renderToString(
    <>
        <BibleHead />
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: MarkdownLink }}>{md}</ReactMarkdown>
    </>,
);
check('badge for Matt 12:13 renders a real link', /<a [^>]*href="https:\/\/bible\.mncoleman\.com\/read\/Matt\/12#v13"[^>]*>Matthew 12:13<\/a>/.test(html));
check('range + chapter-only badges', html.includes('#v23-25') && /href="https:\/\/bible\.mncoleman\.com\/read\/Rom\/8"/.test(html));
check('invalid refs are plain links', ['/bible/Fake/1#v1', '/bible/Matt/12#v999', '/bible/Matt/6/', '/bible/Matt/99'].every((h) => html.includes(`<a href="${h}">`)));
check('ordinary links untouched', html.includes('<a href="/about">') && html.includes('rel="noopener noreferrer"'));
check('card text is NOT in SSR html until opened (card is lazy)', !html.includes('stretched forth'));
// Baked props travel in the RSC payload; verify via the data builder directly.
import { bakeVerseLink } from '@/lib/bible-server';
const m = bakeVerseLink('/bible/Matt/12#v13')!;
check('baked KJV text for Matt 12:13', m.kjv.verses[0].t?.includes('Stretch forth thine hand') === true, JSON.stringify(m.kjv.verses[0].t));
check('baked WEB text for Matt 12:13', typeof m.web.verses[0].t === 'string' && m.web.verses[0].t.length > 10);
const r = bakeVerseLink('/bible/Matt/6#v23-25')!;
check('range bakes 3 verses', r.kjv.verses.length === 3 && r.reference === 'Matthew 6:23-25');
const a37 = bakeVerseLink('/bible/Acts/8#v37')!;
check('null verse is flagged', a37.web.verses[0].t === null && a37.kjv.verses[0].t !== null);
const ch = bakeVerseLink('/bible/Rom/8')!;
check('chapter-only: first 3 verses + more', ch.kjv.verses.length === 3 && ch.kjv.more);
check('invalid hrefs -> null', ['/bible/Fake/1#v1', '/bible/Matt/12#v999', undefined, '/blog/x', '/bible/Matt/6#v25-23', '/bible/../../etc/passwd/1'].every((h) => bakeVerseLink(h as string) === null));
// Card markup (open state) rendered through PassageText: both translations present, null shown.
import { PassageText } from '@/components/bible/Passage';
const card = renderToStaticMarkup(<PassageText kjv={a37.kjv} web={a37.web} />);
check("'(not in WEB)' shown for null verse", card.includes('(not in WEB)') && card.includes('class="tr-kjv"') && card.includes('class="tr-web"'));

const out = process.argv[2];
(async () => {
    const sm = await sitemap();
    check('sitemap leaves out the moved reader', !sm.some((e) => e.url.includes('/bible/')));
    if (out) {
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'blog.html'), html);
    }
    console.log(failed ? `\n${failed} FAILED` : '\nall passed');
    process.exit(failed ? 1 : 0);
})();
