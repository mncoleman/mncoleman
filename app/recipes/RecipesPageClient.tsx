'use client';

import { useEffect, useMemo, useState } from 'react';
import { ChefHat, Search } from 'lucide-react';
import { PageEntrance } from '@/components/page-entrance';
import FoldText from '@/components/ui/fold-text';

const ARTIFACTS_API = process.env.NEXT_PUBLIC_ARTIFACTS_API_URL || 'https://artifacts.mncoleman.com';

interface RecipeCard {
    slug: string;
    name: string;
    description?: string;
    url: string;
    ogImage?: string;
    uploadedAt: string;
    updatedAt?: string;
    /** The recipe's folder, from its `category`. */
    category?: string;
    tags?: string[];
}

const ALL = 'All';
const OTHER = 'Other';
const folderOf = (r: RecipeCard) => r.category || OTHER;
const hashOf = (f: string) => f.toLowerCase().replace(/[^a-z0-9]+/g, '-');

function Pill({ on, onClick, children, small }: { on: boolean; onClick: () => void; children: React.ReactNode; small?: boolean }) {
    return (
        <button
            type="button"
            aria-pressed={on}
            onClick={onClick}
            className={`shrink-0 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                small ? 'px-3 py-1.5 text-xs' : 'px-4 py-2 text-sm font-medium'
            } ${on ? 'border-foreground bg-foreground text-background' : 'border-border/50 bg-background/50 text-muted-foreground backdrop-blur-sm hover:border-border hover:text-foreground'}`}
        >
            {children}
        </button>
    );
}

function Card({ r }: { r: RecipeCard }) {
    return (
        <li>
            <a
                href={r.url}
                className="group block overflow-hidden rounded-2xl border border-border/30 bg-background/40 backdrop-blur-xl transition-all hover:-translate-y-0.5 hover:border-border hover:shadow-lg"
            >
                {r.ogImage && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={r.ogImage} alt="" loading="lazy" className="aspect-[1200/630] w-full object-cover" />
                )}
                <div className="p-5">
                    <h3 className="text-lg font-semibold group-hover:underline group-hover:underline-offset-4">{r.name}</h3>
                    {r.description && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{r.description}</p>}
                    {!!r.tags?.length && (
                        <p className="mt-3 flex flex-wrap gap-1.5">
                            {r.tags.map((t) => <span key={t} className="rounded-full border border-border/40 px-2 py-0.5 text-xs text-muted-foreground">{t}</span>)}
                        </p>
                    )}
                </div>
            </a>
        </li>
    );
}

/**
 * Recipes live on the artifact service as recipe-kind artifacts and render there from the
 * recipe template, so this page is only the index: fetched live, so a recipe saved from Claude
 * shows up without a rebuild.
 */
export default function RecipesPageClient() {
    const [recipes, setRecipes] = useState<RecipeCard[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [query, setQuery] = useState('');
    const [folder, setFolder] = useState(ALL);
    const [tags, setTags] = useState<string[]>([]);

    useEffect(() => {
        let live = true;
        fetch(`${ARTIFACTS_API}/api/list`, { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : Promise.reject()))
            .then((d) => {
                if (!live) return;
                const rows = ((d?.artifacts || []) as (RecipeCard & { kind?: string })[]).filter((a) => a.kind === 'recipe');
                rows.sort((a, b) => a.name.localeCompare(b.name));
                setRecipes(rows);
            })
            .catch(() => { if (live) setFailed(true); });
        return () => { live = false; };
    }, []);

    // Folders in name order, uncategorised recipes last under "Other".
    const folders = useMemo(() => {
        const counts = new Map<string, number>();
        for (const r of recipes || []) counts.set(folderOf(r), (counts.get(folderOf(r)) || 0) + 1);
        return [...counts].sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b)));
    }, [recipes]);

    // A folder can be linked to: /recipes#breakfast.
    useEffect(() => {
        if (!folders.length) return;
        const pick = () => {
            const h = decodeURIComponent(location.hash.slice(1));
            const f = folders.find(([name]) => hashOf(name) === h);
            setFolder(f ? f[0] : ALL);
        };
        pick();
        window.addEventListener('hashchange', pick);
        return () => window.removeEventListener('hashchange', pick);
    }, [folders]);

    const chooseFolder = (f: string) => {
        setFolder(f);
        setTags([]);
        history.replaceState(null, '', f === ALL ? location.pathname : `#${hashOf(f)}`);
    };

    const inFolder = useMemo(() => (recipes || []).filter((r) => folder === ALL || folderOf(r) === folder), [recipes, folder]);

    // Tags on the recipes in view, most used first.
    const tagList = useMemo(() => {
        const counts = new Map<string, number>();
        for (const r of inFolder) for (const t of r.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
        return [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([t]) => t);
    }, [inFolder]);

    const shown = useMemo(() => {
        const q = query.trim().toLowerCase();
        return inFolder.filter(
            (r) =>
                tags.every((t) => r.tags?.includes(t)) &&
                (!q || `${r.name} ${r.description || ''} ${(r.tags || []).join(' ')}`.toLowerCase().includes(q)),
        );
    }, [inFolder, tags, query]);

    const filtering = tags.length > 0 || query.trim() !== '';
    const sections = folder === ALL && !filtering && folders.length > 1;
    const clear = () => { setTags([]); setQuery(''); chooseFolder(ALL); };

    return (
        <PageEntrance>
            <div className="container mx-auto max-w-5xl px-4 py-16">
                <header className="mb-10 text-center text-balance">
                    <h1 className="mb-4 text-6xl font-bold leading-tight tracking-tight md:text-7xl lg:text-[6.75rem]">
                        <FoldText text="Recipes" fontSize="inherit" fontWeight={700} hoverRefold />
                    </h1>
                    <p className="mx-auto mb-8 max-w-2xl text-lg text-muted-foreground">
                        Each one is a single chart: ingredients down the side, every step across, ready to print.
                    </p>
                    {recipes && recipes.length > 0 && folders.length > 1 && (
                        <nav aria-label="Recipe folders" className="-mx-4 mb-4 flex justify-start gap-2 overflow-x-auto px-4 sm:justify-center">
                            <Pill on={folder === ALL} onClick={() => chooseFolder(ALL)}>All <span className="opacity-60">{recipes.length}</span></Pill>
                            {folders.map(([name, n]) => (
                                <Pill key={name} on={folder === name} onClick={() => chooseFolder(name)}>{name} <span className="opacity-60">{n}</span></Pill>
                            ))}
                        </nav>
                    )}
                    {tagList.length > 1 && (
                        <div role="group" aria-label="Filter by tag" className="-mx-4 mb-6 flex justify-start gap-1.5 overflow-x-auto px-4 sm:flex-wrap sm:justify-center">
                            {tagList.map((t) => (
                                <Pill key={t} small on={tags.includes(t)} onClick={() => setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]))}>{t}</Pill>
                            ))}
                        </div>
                    )}
                    {recipes && recipes.length > 6 && (
                        <label className="mx-auto flex max-w-md items-center gap-2 rounded-full border border-border/50 bg-background/50 px-4 py-2 backdrop-blur-sm focus-within:ring-2 focus-within:ring-ring">
                            <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                            <input
                                value={query}
                                onChange={(e) => setQuery(e.target.value)}
                                placeholder="Search recipes"
                                aria-label="Search recipes"
                                className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                            />
                        </label>
                    )}
                </header>

                {failed ? (
                    <p className="text-center text-muted-foreground">Recipes could not be loaded right now.</p>
                ) : recipes === null ? (
                    <div className="grid grid-cols-1 gap-6 md:grid-cols-2" aria-busy="true">
                        {[0, 1, 2, 3].map((i) => <div key={i} className="h-64 animate-pulse rounded-2xl border border-border/30 bg-muted/30" />)}
                    </div>
                ) : shown.length === 0 ? (
                    <div className="flex flex-col items-center gap-3 py-16 text-muted-foreground">
                        <ChefHat className="h-8 w-8" aria-hidden="true" />
                        {recipes.length === 0 ? 'No recipes yet.' : 'Nothing matches those filters.'}
                        {recipes.length > 0 && (
                            <button type="button" onClick={clear} className="text-sm text-foreground underline underline-offset-4">Clear filters</button>
                        )}
                    </div>
                ) : sections ? (
                    <div className="space-y-12">
                        {folders.map(([name, n]) => (
                            <section key={name} aria-labelledby={`folder-${hashOf(name)}`}>
                                <h2 id={`folder-${hashOf(name)}`} className="mb-4 flex items-baseline gap-2 text-2xl font-semibold">
                                    <button type="button" onClick={() => chooseFolder(name)} className="hover:underline hover:underline-offset-4">{name}</button>
                                    <span className="text-sm font-normal text-muted-foreground">{n}</span>
                                </h2>
                                <ul className="grid grid-cols-1 gap-6 md:grid-cols-2">
                                    {shown.filter((r) => folderOf(r) === name).map((r) => <Card key={r.slug} r={r} />)}
                                </ul>
                            </section>
                        ))}
                    </div>
                ) : (
                    <>
                        {filtering && (
                            <p className="mb-4 text-sm text-muted-foreground" aria-live="polite">
                                {shown.length} {shown.length === 1 ? 'recipe' : 'recipes'} ·{' '}
                                <button type="button" onClick={clear} className="underline underline-offset-4 hover:text-foreground">Clear filters</button>
                            </p>
                        )}
                        <ul className="grid grid-cols-1 gap-6 md:grid-cols-2">
                            {shown.map((r) => <Card key={r.slug} r={r} />)}
                        </ul>
                    </>
                )}
            </div>
        </PageEntrance>
    );
}
