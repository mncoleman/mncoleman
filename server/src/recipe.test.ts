import { describe, expect, test } from 'bun:test';
import { blankBoxes, fillTemplate, renderChart, renderRecipe, renderTimeline, timelineSteps, validateRecipe } from './recipe';
import { MUFFIN, PASTA } from './recipe-fixtures';

describe('validateRecipe', () => {
    test('accepts both fixtures unchanged', () => {
        for (const r of [PASTA, MUFFIN]) {
            const c = validateRecipe(r);
            expect(c.ok).toBe(true);
            if (c.ok) expect(c.recipe).toEqual(r);
        }
    });
    test('names every problem by path', () => {
        const c = validateRecipe({ title: '', ingredients: [{ name: 'x' }], steps: [{ label: 'a', col: 1, from: 0, to: 1 }, { label: 'b', col: 0, from: 1, to: 1 }] });
        expect(c.ok).toBe(false);
        if (!c.ok) expect(c.errors.map((e) => e.path).sort()).toEqual(['steps[0].from', 'steps[1].col', 'title']);
    });
    test('refuses overlapping steps', () => {
        const c = validateRecipe({ ...MUFFIN, steps: [...MUFFIN.steps, { label: 'dup', col: 3, from: 4, to: 4 }] });
        expect(c.ok).toBe(false);
        if (!c.ok) expect(c.errors[0].reason).toContain('overlaps');
    });
    test('refuses a non-http source url', () => {
        const c = validateRecipe({ ...MUFFIN, source: { text: 'x', url: 'javascript:alert(1)' } });
        expect(c.ok).toBe(false);
    });
    test('category is trimmed and capitalised so folders match', () => {
        const c = validateRecipe({ ...MUFFIN, category: '  breakfast ' });
        expect(c.ok && c.recipe.category).toBe('Breakfast');
    });
    test('warns about an ingredient no step covers', () => {
        const c = validateRecipe({ ...MUFFIN, steps: MUFFIN.steps.filter((s) => s.label !== 'add').map((s) => ({ ...s, from: 1, to: 1 })) });
        expect(c.ok).toBe(true);
        expect(c.warnings.some((w) => w.path === 'ingredients[1]')).toBe(true);
    });
});

describe('chart layout', () => {
    test('pasta: Parmesan and lemon leave one 5-column blank box', () => {
        expect(blankBoxes(16, 7, PASTA.steps)).toEqual([{ row: 15, col: 1, rows: 2, cols: 5 }]);
    });
    test('muffin: a blank above "add" and a blank beside it', () => {
        expect(blankBoxes(7, 5, MUFFIN.steps)).toEqual([
            { row: 1, col: 2, rows: 1, cols: 1 },
            { row: 2, col: 1, rows: 6, cols: 1 },
        ]);
    });
    test('escapes recipe text', () => {
        const html = renderChart({ ...MUFFIN, ingredients: [{ name: '<img src=x onerror=alert(1)>' }, ...MUFFIN.ingredients.slice(1)] });
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;img');
    });
});

describe('timeline', () => {
    test('pasta: step 3 brings in both column-1 steps, the simmer steps carry on', () => {
        const { steps, loose } = timelineSteps(PASTA);
        expect(steps[0].adds).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        expect(steps[2]).toMatchObject({ n: 3, inputs: [1, 2], adds: [], passive: false });
        expect(steps.slice(3, 6).every((s) => s.passive)).toBe(true);
        expect(steps[6]).toMatchObject({ inputs: [6], adds: [14, 15], passive: false });
        expect(loose).toEqual([]);
    });
    test('muffin: "add" is its own branch, "stir" brings in both', () => {
        const { steps } = timelineSteps(MUFFIN);
        expect(steps.map((s) => [s.inputs, s.adds])).toEqual([
            [[], [0]],
            [[], [1, 2, 3, 4, 5, 6]],
            [[1, 2], []],
            [[3], []],
            [[4], []],
        ]);
    });
    test('a partial overlap and a two-column step resolve per row', () => {
        const r = { title: 't', ingredients: [{ name: 'a' }, { name: 'b' }, { name: 'c' }], steps: [
            { label: 'x', col: 1, from: 1, to: 1, cols: 2 }, { label: 'y', col: 2, from: 2, to: 2 }, { label: 'z', col: 3, from: 1, to: 3 },
        ] };
        expect(timelineSteps(r).steps.map((s) => [s.label, s.inputs, s.adds])).toEqual([['x', [], [0]], ['y', [], [1]], ['z', [1, 2], [2]]]);
    });
    test('every ingredient and every step appears exactly once, escaped', () => {
        for (const r of [PASTA, MUFFIN]) {
            const html = renderTimeline(r);
            expect((html.match(/class="rc-name"/g) || []).length).toBe(r.ingredients.length);
            expect((html.match(/class="rc-tl-label"/g) || []).length).toBe(r.steps.length);
        }
        const html = renderTimeline({ ...MUFFIN, steps: [{ ...MUFFIN.steps[0], label: '<b>x</b>' }, ...MUFFIN.steps.slice(1)] });
        expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    });
    test('an uncovered ingredient is listed once under Also', () => {
        const html = renderTimeline({ ...MUFFIN, steps: MUFFIN.steps.map((s) => ({ ...s, to: Math.min(s.to, 6) })) });
        expect(html).toContain('>Also<');
        expect((html.match(/class="rc-name"/g) || []).length).toBe(MUFFIN.ingredients.length);
    });
});

describe('template', () => {
    test('a value cannot introduce a placeholder', () => {
        expect(fillTemplate('{{title}} {{chart}}', { title: '{{chart}}', chart: 'C' })).toBe('{{chart}} C');
    });
    test('empty sections drop out', () => {
        expect(fillTemplate('a{{#notes}}<n>{{notes}}</n>{{/notes}}b', { notes: '' })).toBe('ab');
    });
    test('renders a whole page', () => {
        const page = renderRecipe('<title>{{title}}</title>{{head}}{{toolbar}}{{chart}}', PASTA, { url: 'https://example.com/a/x', description: 'Weeknight pasta' });
        expect(page).toContain('One-Pot Creamy Tomato Pesto Pasta');
        expect(page).toContain('<meta name="description" content="Weeknight pasta">');
        expect(page).toContain('data-url="https://example.com/a/x"');
    });
});
