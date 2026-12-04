import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { join, resolve } from 'node:path';
import {
    ensureRoot,
    exists as slugExists,
    save,
    SlugTakenError,
    getMeta,
    getFile,
    listAll,
    remove,
    saveOg,
    getOg,
    updateMeta,
    replaceFile,
    getTemplateOverride,
    setTemplateOverride,
    type ArtifactMeta,
    type Visibility,
} from './storage';
import {
    MAX_RECIPE_BYTES, MAX_TEMPLATE_BYTES, PLACEHOLDER_DOCS, RECIPE_FILENAME, RECIPE_KIND, renderRecipe, validateRecipe, type Recipe,
} from './recipe';
import { PASTA } from './recipe-fixtures';
import { isValidSlug, suggestFromFilename } from './slugs';
import { requireAuth } from './auth';
import { renderOg, OG_VERSION } from './og';
import { signSlugCookie, verifySlugCookie, cookieName, parseCookies } from './cookies';
import { PREVIEW_PARAM, verifyPreviewToken } from './preview-token';
import { notFoundPage, passwordPromptPage, artifactDetailsPage } from './pages';
import { encryptPassword, decryptPassword } from './crypto';
import {
    ensureLibraryRoot,
    libraryItemExists,
    createLibraryItem,
    getLibraryMeta,
    updateLibraryMeta,
    getPromptText,
    replacePromptText,
    getSkillMd,
    getSkillBody,
    writeSkillBody,
    listSkillResources,
    reconcileSkillResources,
    saveLibraryOg,
    getLibraryOg,
    saveSkillZip,
    getSkillZip,
    listAllLibraryItems,
    removeLibraryItem,
    isResourceFolder,
    type LibraryItemMeta,
    type LibraryKind,
    type ResourceFile,
} from './library-storage';
import { buildSkillZip } from './library-zip';
import { libraryDetailsPage } from './library-pages';
import { registerCollabRoutes, canAccessArtifact, hasAllArtifacts, canManageSecrets } from './artifact-collab';
import { deleteNotesForSlug } from './artifact-notes-db';
import { injectSelectHelper, SELECT_MODE_PARAM } from './select-helper';

const STORAGE_ROOT = resolve(process.env.STORAGE_ROOT || '/srv/artifacts');
const RESERVED_FILENAMES = new Set(['..', '.', 'meta.json', 'og.png', '']);
const ROOT_REDIRECT = process.env.ROOT_REDIRECT || 'https://mncoleman.com/artifacts/';
const SITE_FAVICON_SVG = 'https://mncoleman.com/icon.svg';
const SITE_FAVICON_ICO = 'https://mncoleman.com/favicon.ico';

function normalizeMimeType(t: string): string {
    return (t || 'application/octet-stream').split(';')[0].trim().toLowerCase();
}

await ensureRoot();
await ensureLibraryRoot();

const PUBLIC_BASE = (process.env.PUBLIC_BASE_URL || 'https://artifacts.mncoleman.com').replace(/\/$/, '');
const MAX_BYTES = parseInt(process.env.MAX_UPLOAD_BYTES || `${25 * 1024 * 1024}`, 10);
const LIBRARY_MAX_BODY_BYTES = 100 * 1024; // prompt text / SKILL.md body
const LIBRARY_MAX_RESOURCE_BYTES = 5 * 1024 * 1024; // per scripts/references/assets file
const LIBRARY_MAX_SKILL_TOTAL_BYTES = 20 * 1024 * 1024; // total skill payload (well under the 50MB Claude-apps zip cap)
const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'https://mncoleman.com,http://localhost:3000')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const DEFAULT_RECIPE_TEMPLATE = await Bun.file(new URL('./recipe-template.html', import.meta.url)).text();
const RECIPES_INDEX_URL = process.env.RECIPES_INDEX_URL || 'https://mncoleman.com/recipes';

async function recipeTemplate(): Promise<string> {
    return (await getTemplateOverride()) ?? DEFAULT_RECIPE_TEMPLATE;
}

/**
 * Folder names are free text, so "soups" and "Soups " would split one folder in two.
 * Whitespace is collapsed, and a name matching an existing folder case-insensitively
 * takes that folder's spelling. Empty means no folder.
 */
async function normalizeFolder(raw: string | null): Promise<string | undefined> {
    const v = (raw || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!v) return undefined;
    const known = new Set((await listAll()).map((m) => m.folder).filter((f): f is string => !!f));
    for (const f of known) if (f.toLowerCase() === v.toLowerCase()) return f;
    return v;
}

/** A stored recipe, re-validated. Null when the file is missing or no longer passes. */
async function readStoredRecipe(slug: string, meta: ArtifactMeta): Promise<Recipe | null> {
    try {
        const checked = validateRecipe(JSON.parse((await getFile(slug, meta.filename)).toString('utf-8')));
        return checked.ok ? checked.recipe : null;
    } catch {
        return null;
    }
}

/** Parses and checks an uploaded recipe.json. Returns the bytes to store, or a 422 body. */
async function readRecipeFile(file: File): Promise<{ recipe: Recipe; bytes: ArrayBuffer; warnings: unknown[] } | { error: Record<string, unknown> }> {
    if (file.size > MAX_RECIPE_BYTES) return { error: { error: `recipe too large (max ${MAX_RECIPE_BYTES} bytes)` } };
    let data: unknown;
    try {
        data = JSON.parse(await file.text());
    } catch {
        return { error: { error: 'invalid_json', message: 'The recipe file must be JSON.' } };
    }
    const checked = validateRecipe(data);
    if (!checked.ok) return { error: { error: 'validation_failed', errors: checked.errors, warnings: checked.warnings } };
    const bytes = new TextEncoder().encode(JSON.stringify(checked.recipe, null, 2)).buffer as ArrayBuffer;
    return { recipe: checked.recipe, bytes, warnings: checked.warnings };
}

const app = new Hono();

app.use(
    '/api/*',
    cors({
        origin: (origin) => (CORS_ORIGINS.includes(origin) ? origin : null),
        allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Authorization', 'Content-Type'],
        maxAge: 600,
    })
);

app.get('/health', (c) => c.text('ok'));

function publicArtifactView(m: ArtifactMeta) {
    return {
        id: m.slug,
        slug: m.slug,
        name: m.name,
        description: m.description,
        type: normalizeMimeType(m.type),
        size: m.size,
        uploadedAt: m.uploadedAt,
        filename: m.filename,
        url: `${PUBLIC_BASE}/a/${m.slug}`,
        downloadUrl: `${PUBLIC_BASE}/raw/${m.slug}`,
        ogImage: `${PUBLIC_BASE}/og/${m.slug}.png`,
        // Legacy artifacts written before Phase 4 didn't have this field — default to public.
        visibility: m.visibility ?? 'public',
        source: 'dynamic' as const,
        ...(m.kind ? { kind: m.kind } : {}),
        ...(m.updatedAt ? { updatedAt: m.updatedAt } : {}),
    };
}

// Only super admins may see the decrypted plaintext. Fail closed: a token minted
// before the Worker started stamping `role` (still in flight during a rollout)
// has no claim at all, and must land in the omit branch — hence the strict
// equality against the literal rather than a truthiness or !== 'admin' test.
function canSeePasswords(c: Context): boolean {
    const user = c.get('user') as { role?: string } | undefined;
    return user?.role === 'super_admin';
}

function adminArtifactView(m: ArtifactMeta, withPassword: boolean) {
    return {
        ...publicArtifactView(m),
        // Folders organise the admin panel; they are not published.
        ...(m.folder ? { folder: m.folder } : {}),
        hasPassword: !!m.passwordHash,
        // Plaintext password decrypted from the at-rest cipher. Omitted entirely
        // for non-super-admins; `null` means super admin but no cipher on disk
        // (legacy private artifacts uploaded before AES storage was added).
        ...(withPassword ? { password: decryptPassword(m.passwordCipher) } : {}),
    };
}

/**
 * A recipe's folder and tags, for the recipes page's filters. They live in recipe.json, so
 * they are read from it, once per saved version of the recipe.
 */
const recipeFacets = new Map<string, { at: string; category?: string; tags?: string[] }>();
async function recipeFacetsOf(m: ArtifactMeta): Promise<{ category?: string; tags?: string[] }> {
    const at = m.updatedAt || m.uploadedAt;
    const hit = recipeFacets.get(m.slug);
    if (hit && hit.at === at) return hit;
    const r = await readStoredRecipe(m.slug, m);
    const facets = { at, ...(r?.category ? { category: r.category } : {}), ...(r?.tags?.length ? { tags: r.tags } : {}) };
    recipeFacets.set(m.slug, facets);
    return facets;
}

app.get('/api/list', async (c) => {
    const all = await listAll();
    const metas = all.filter((m) => m.visibility !== 'private');
    const views = await Promise.all(
        metas.map(async (m) => {
            if (m.kind !== RECIPE_KIND) return publicArtifactView(m);
            const { category, tags } = await recipeFacetsOf(m);
            return { ...publicArtifactView(m), ...(category ? { category } : {}), ...(tags ? { tags } : {}) };
        }),
    );
    const body = JSON.stringify({ artifacts: views });
    // The newest change of any kind: an in-place edit (a recipe update, a rename) moves
    // updatedAt but not uploadedAt, and must still bust the tag.
    const latest = metas.reduce((t, m) => (m.updatedAt && m.updatedAt > t ? m.updatedAt : m.uploadedAt > t ? m.uploadedAt : t), '0');
    const etag = `W/"${metas.length}-${latest}"`;
    if (c.req.header('If-None-Match') === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
    }
    return new Response(body, {
        headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=30, stale-while-revalidate=60',
            ETag: etag,
        },
    });
});

// Admin-only listing — includes private artifacts (with hasPassword flag, never the hash).
app.get('/api/admin/list', requireAuth, async (c) => {
    // Editors see only the artifacts they were granted; the claim is the gate.
    const metas = (await listAll()).filter((m) => canAccessArtifact(c, m.slug));
    // Bound to a local so `.map` can't pass the array index in as `withPassword`.
    const withPassword = canSeePasswords(c);
    return c.json({
        artifacts: metas.map((m) => ({ ...adminArtifactView(m, withPassword), editable: normalizeMimeType(m.type) === 'text/html', updatedAt: m.updatedAt ?? null })),
        canUpload: hasAllArtifacts(c),
        canManageSecrets: canManageSecrets(c),
    });
});

app.post('/api/upload', requireAuth, async (c) => {
    if (!hasAllArtifacts(c)) return c.json({ error: 'You can edit the artifacts you were given, but not upload new ones.' }, 403);
    let form: FormData;
    try {
        form = await c.req.formData();
    } catch {
        return c.json({ error: 'invalid multipart body' }, 400);
    }

    const file = form.get('file');
    if (!(file instanceof File)) {
        return c.json({ error: 'file required' }, 400);
    }
    if (file.size === 0) {
        return c.json({ error: 'file is empty' }, 400);
    }
    if (file.size > MAX_BYTES) {
        return c.json({ error: `file too large (max ${MAX_BYTES} bytes)` }, 413);
    }

    // A recipe arrives as recipe.json and is checked before anything is written.
    const isRecipe = form.get('kind') === RECIPE_KIND;
    let recipe: Recipe | null = null;
    let recipeBytes: ArrayBuffer | null = null;
    let recipeWarnings: unknown[] = [];
    if (isRecipe) {
        const read = await readRecipeFile(file);
        if ('error' in read) return c.json(read.error, 422);
        ({ recipe, bytes: recipeBytes, warnings: recipeWarnings } = read);
    }

    let slug = ((form.get('slug') as string | null) || '').trim().toLowerCase();
    if (!slug) slug = recipe ? suggestFromFilename(recipe.title) : suggestFromFilename(file.name);
    if (!isValidSlug(slug)) {
        return c.json(
            { error: 'invalid slug — use 3-60 chars of [a-z0-9-], must start and end with alphanumeric' },
            400
        );
    }

    let safeFilename = isRecipe ? RECIPE_FILENAME : file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'file';
    if (RESERVED_FILENAMES.has(safeFilename) || safeFilename.startsWith('.')) {
        safeFilename = `file_${safeFilename.replace(/^\.+/, '')}` || 'file';
    }
    const resolvedPath = resolve(join(STORAGE_ROOT, slug, safeFilename));
    const slugDir = resolve(join(STORAGE_ROOT, slug)) + '/';
    if (!resolvedPath.startsWith(slugDir)) {
        return c.json({ error: 'invalid filename' }, 400);
    }

    const buf = recipeBytes ?? await file.arrayBuffer();
    if (buf.byteLength > MAX_BYTES) {
        return c.json({ error: `file too large (max ${MAX_BYTES} bytes)` }, 413);
    }

    const visibility: Visibility =
        ((form.get('visibility') as string | null) || 'public') === 'private' ? 'private' : 'public';
    const password = (form.get('password') as string | null) || '';
    if (visibility === 'private') {
        if (password.length < 4) {
            return c.json({ error: 'private artifacts require a password of at least 4 characters' }, 400);
        }
        if (password.length > 200) {
            return c.json({ error: 'password too long' }, 400);
        }
    }

    // Recipes land in "Recipes" unless told otherwise; anything else has no folder by default.
    const folder = await normalizeFolder((form.get('folder') as string | null) ?? (isRecipe ? 'Recipes' : null));
    const meta: ArtifactMeta = {
        slug,
        name: ((form.get('name') as string | null) || recipe?.title || file.name).slice(0, 200),
        description: ((form.get('description') as string | null) || recipe?.summary || '').slice(0, 500),
        filename: safeFilename,
        type: isRecipe ? 'application/json' : normalizeMimeType(file.type),
        ...(isRecipe ? { kind: RECIPE_KIND } : {}),
        ...(folder ? { folder } : {}),
        size: buf.byteLength,
        uploadedAt: new Date().toISOString(),
        visibility,
        ...(visibility === 'private'
            ? {
                  passwordHash: await Bun.password.hash(password),
                  passwordCipher: encryptPassword(password),
              }
            : {}),
    };

    try {
        await save(slug, buf, meta);
    } catch (e) {
        if (e instanceof SlugTakenError) {
            return c.json({ error: 'slug already in use' }, 409);
        }
        throw e;
    }

    // Render OG image in the background — don't block the upload response.
    queueMicrotask(async () => {
        try {
            const png = await renderOg(meta.name, isRecipe ? 'mncoleman · Recipe' : 'mncoleman · Artifact', meta.description);
            await saveOg(slug, png);
            await updateMeta(slug, { ...meta, ogVersion: OG_VERSION });
        } catch (e) {
            console.error('[og] render failed:', e);
        }
    });

    return c.json({ ok: true, artifact: adminArtifactView(meta, canSeePasswords(c)), ...(isRecipe ? { warnings: recipeWarnings } : {}) }, 201);
});

app.delete('/api/:slug', requireAuth, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return c.json({ error: 'invalid slug' }, 400);
    if (!hasAllArtifacts(c)) return c.json({ error: 'You cannot delete artifacts.' }, 403);
    if (!(await slugExists(slug))) return c.json({ error: 'not found' }, 404);
    await remove(slug);
    deleteNotesForSlug(slug);
    return c.json({ ok: true });
});

// Edit an existing artifact. Multipart body; all fields optional.
//   name, description     — metadata
//   visibility            — 'public' | 'private'
//   password              — required when transitioning to private (or to rotate)
//   clearPassword=true    — accepted but ignored; visibility=public always drops
//                           the hash and the at-rest cipher
//   file                  — replaces the underlying file (size/type/filename update too)
app.patch('/api/:slug', requireAuth, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return c.json({ error: 'invalid slug' }, 400);
    if (!canAccessArtifact(c, slug)) return c.json({ error: 'You do not have access to this artifact.' }, 403);
    const existing = await getMeta(slug);
    if (!existing) return c.json({ error: 'not found' }, 404);

    let form: FormData;
    try {
        form = await c.req.formData();
    } catch {
        return c.json({ error: 'invalid multipart body' }, 400);
    }

    // Editors may change an artifact's content and wording, never who can see
    // it: visibility and the password are site-admin only.
    if (!canManageSecrets(c) && (form.has('visibility') || form.has('password') || form.has('clearPassword'))) {
        return c.json({ error: 'Only a site admin can change an artifact\'s visibility or password.' }, 403);
    }

    const next: ArtifactMeta = { ...existing, visibility: existing.visibility ?? 'public' };
    // Name *and* description are both rendered onto the OG card, so either one
    // changing invalidates it.
    let ogChanged = false;

    if (form.has('name')) {
        const v = ((form.get('name') as string | null) || '').slice(0, 200);
        if (v && v !== next.name) { next.name = v; ogChanged = true; }
    }
    if (form.has('description')) {
        const v = ((form.get('description') as string | null) || '').slice(0, 500);
        if (v !== next.description) { next.description = v; ogChanged = true; }
    }

    if (form.has('folder')) next.folder = await normalizeFolder(form.get('folder') as string | null);
    if (!next.folder) delete next.folder;

    const newVisibility = form.get('visibility') as string | null;
    const newPassword = (form.get('password') as string | null) || '';

    if (newVisibility === 'private' || (next.visibility === 'private' && newVisibility === null && newPassword)) {
        // Setting private OR rotating password on already-private artifact.
        if (newPassword) {
            if (newPassword.length < 4 || newPassword.length > 200) {
                return c.json({ error: 'password must be 4-200 chars' }, 400);
            }
            next.passwordHash = await Bun.password.hash(newPassword);
            next.passwordCipher = encryptPassword(newPassword);
        } else if (next.visibility !== 'private' || !next.passwordHash) {
            // Going private with no password and no existing one — not allowed.
            return c.json({ error: 'private artifacts require a password' }, 400);
        }
        next.visibility = 'private';
    } else if (newVisibility === 'public') {
        next.visibility = 'public';
        // A public artifact keeps no secret — leaving the cipher behind would
        // hand the plaintext back out on the next admin read.
        delete next.passwordHash;
        delete next.passwordCipher;
    }

    // Optional file replacement. A recipe's file is always recipe.json and is re-checked,
    // and its title and summary follow into the name and description unless those were sent.
    const file = form.get('file');
    let recipeWarnings: unknown[] | undefined;
    if (existing.kind === RECIPE_KIND && file instanceof File && file.size > 0) {
        const read = await readRecipeFile(file);
        if ('error' in read) return c.json(read.error, 422);
        recipeWarnings = read.warnings;
        await replaceFile(slug, existing.filename, RECIPE_FILENAME, read.bytes);
        next.filename = RECIPE_FILENAME;
        next.type = 'application/json';
        next.size = read.bytes.byteLength;
        if (!form.has('name') && read.recipe.title !== next.name) { next.name = read.recipe.title.slice(0, 200); ogChanged = true; }
        if (!form.has('description') && (read.recipe.summary || '') !== next.description) { next.description = (read.recipe.summary || '').slice(0, 500); ogChanged = true; }
    } else if (file instanceof File && file.size > 0) {
        if (file.size > MAX_BYTES) {
            return c.json({ error: `file too large (max ${MAX_BYTES} bytes)` }, 413);
        }
        let safeFilename = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) || 'file';
        if (RESERVED_FILENAMES.has(safeFilename) || safeFilename.startsWith('.')) {
            safeFilename = `file_${safeFilename.replace(/^\.+/, '')}` || 'file';
        }
        const resolvedPath = resolve(join(STORAGE_ROOT, slug, safeFilename));
        const slugDir = resolve(join(STORAGE_ROOT, slug)) + '/';
        if (!resolvedPath.startsWith(slugDir)) {
            return c.json({ error: 'invalid filename' }, 400);
        }
        const buf = await file.arrayBuffer();
        await replaceFile(slug, existing.filename, safeFilename, buf);
        next.filename = safeFilename;
        next.type = normalizeMimeType(file.type);
        next.size = buf.byteLength;
        next.uploadedAt = new Date().toISOString();
    }

    next.updatedAt = new Date().toISOString();
    await updateMeta(slug, next);

    if (ogChanged) {
        // Re-render in the background — never block the update response.
        queueMicrotask(async () => {
            try {
                const png = await renderOg(next.name, next.kind === RECIPE_KIND ? 'mncoleman · Recipe' : 'mncoleman · Artifact', next.description);
                await saveOg(slug, png);
                await updateMeta(slug, { ...next, ogVersion: OG_VERSION });
            } catch (e) {
                console.error('[og] re-render failed:', e);
            }
        });
    }

    return c.json({ ok: true, artifact: adminArtifactView(next, canSeePasswords(c)), ...(recipeWarnings ? { warnings: recipeWarnings } : {}) });
});

// The recipe template. Everyone who can edit artifacts may read it and preview with it;
// only a site admin or the owner may change it, since it reaches every recipe at once.
app.get('/api/recipes/template', requireAuth, async (c) => {
    const override = await getTemplateOverride();
    return c.json({
        template: override ?? DEFAULT_RECIPE_TEMPLATE,
        isDefault: override === null,
        defaultTemplate: DEFAULT_RECIPE_TEMPLATE,
        placeholders: PLACEHOLDER_DOCS,
        canEdit: canManageSecrets(c),
    });
});

app.put('/api/recipes/template', requireAuth, async (c) => {
    if (!canManageSecrets(c)) return c.json({ error: 'Only a site admin can change the recipe template.' }, 403);
    const body = await c.req.json().catch(() => null) as { template?: unknown; reset?: unknown } | null;
    if (body?.reset === true) {
        await setTemplateOverride(null);
        return c.json({ ok: true, isDefault: true });
    }
    const t = body?.template;
    if (typeof t !== 'string' || !t.trim()) return c.json({ error: 'template must be a non-empty string' }, 400);
    if (t.length > MAX_TEMPLATE_BYTES) return c.json({ error: `template too large (max ${MAX_TEMPLATE_BYTES} characters)` }, 413);
    if (!t.includes('{{chart}}')) return c.json({ error: 'the template must include {{chart}}' }, 400);
    await setTemplateOverride(t);
    return c.json({ ok: true, isDefault: false });
});

// Renders a draft template against a sample recipe (or one of yours) for the editor's
// preview. Returned as JSON for an iframe srcdoc, so it is never served as a page here.
app.post('/api/recipes/preview', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null) as { template?: unknown; slug?: unknown } | null;
    const template = typeof body?.template === 'string' && body.template.trim() ? body.template.slice(0, MAX_TEMPLATE_BYTES) : await recipeTemplate();
    let recipe: Recipe = PASTA;
    if (typeof body?.slug === 'string' && isValidSlug(body.slug) && canAccessArtifact(c, body.slug)) {
        const m = await getMeta(body.slug);
        const stored = m?.kind === RECIPE_KIND ? await readStoredRecipe(body.slug, m) : null;
        if (stored) recipe = stored;
    }
    return c.json({ html: renderRecipe(template, recipe, { url: `${PUBLIC_BASE}/a/preview`, indexUrl: RECIPES_INDEX_URL }) });
});

app.get('/og/:filename', async (c) => {
    const filename = c.req.param('filename');
    const m = filename.match(/^([a-z0-9][a-z0-9-]{0,59})\.png$/);
    if (!m) return c.notFound();
    const slug = m[1];
    let png = await getOg(slug);

    // Cards published before the current design are re-rendered on first read,
    // so a redesign reaches existing artifacts without touching each one.
    const meta = await getMeta(slug);
    if (meta && meta.ogVersion !== OG_VERSION) {
        try {
            png = await renderOg(meta.name, meta.kind === RECIPE_KIND ? 'mncoleman · Recipe' : 'mncoleman · Artifact', meta.description);
            await saveOg(slug, png);
            await updateMeta(slug, { ...meta, ogVersion: OG_VERSION });
        } catch (e) {
            console.error('[og] lazy re-render failed:', e);
        }
    }

    if (!png) return c.notFound();
    return new Response(png, {
        headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400',
        },
    });
});

function escapeAttr(s: string): string {
    return s.replace(/[&<>"']/g, (ch) =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!
    );
}

function injectOgMeta(html: string, meta: ArtifactMeta): string {
    const ogUrl = `${PUBLIC_BASE}/og/${meta.slug}.png`;
    const pageUrl = `${PUBLIC_BASE}/a/${meta.slug}`;
    const desc = meta.description || `mncoleman Artifact: ${meta.name}`;

    const tags: string[] = [
        `<meta property="og:title" content="${escapeAttr(meta.name)}">`,
        `<meta property="og:description" content="${escapeAttr(desc)}">`,
        `<meta property="og:image" content="${ogUrl}">`,
        `<meta property="og:url" content="${pageUrl}">`,
        `<meta property="og:type" content="article">`,
        `<meta name="twitter:card" content="summary_large_image">`,
        `<meta name="twitter:title" content="${escapeAttr(meta.name)}">`,
        `<meta name="twitter:description" content="${escapeAttr(desc)}">`,
        `<meta name="twitter:image" content="${ogUrl}">`,
    ];

    // Inject the mncoleman favicon when the artifact HTML didn't ship one.
    if (!/<link\s+[^>]*rel=["']?(?:shortcut\s+)?icon/i.test(html)) {
        tags.push(`<link rel="icon" type="image/svg+xml" href="${SITE_FAVICON_SVG}">`);
        tags.push(`<link rel="alternate icon" href="${SITE_FAVICON_ICO}">`);
    }

    const block = tags.join('\n    ');
    if (/<\/head>/i.test(html)) {
        return html.replace(/<\/head>/i, `    ${block}\n  </head>`);
    }
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, (m) => `${m}\n    ${block}`);
    }
    return `<!DOCTYPE html><html><head>${block}</head><body>${html}</body></html>`;
}

/** Returns true if the request carries a valid unlock cookie for this slug. */
function isUnlocked(c: any, slug: string): boolean {
    const cookies = parseCookies(c.req.header('Cookie'));
    return verifySlugCookie(cookies[cookieName(slug)], slug);
}

// Shareable details / landing page for an instant artifact. Renders the artifact's
// metadata + action buttons with the correct OG image, instead of opening the artifact.
// Registered before /a/:slug — distinct path (two segments), but kept first for clarity.
app.get('/a/:slug/details', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const meta = await getMeta(slug);
    if (!meta) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    const isPrivate = meta.visibility === 'private';
    const normType = normalizeMimeType(meta.type);
    const html = artifactDetailsPage({
        slug,
        name: meta.name,
        description: meta.description,
        type: normType,
        size: meta.size,
        uploadedAt: meta.uploadedAt,
        publicBase: PUBLIC_BASE,
        viewable: meta.kind === RECIPE_KIND || normType === 'text/html' || normType === 'application/pdf' || normType.startsWith('image/'),
        isPrivate,
    });
    return new Response(html, {
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': isPrivate ? 'no-store' : 'public, max-age=300',
            ...(isPrivate ? { 'X-Robots-Tag': 'noindex' } : {}),
        },
    });
});

/** The unlock cookie, set identically by a correct password and by a valid admin preview token. */
function unlockCookie(slug: string): string {
    return `${cookieName(slug)}=${signSlugCookie(slug, 60 * 60 * 24)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`;
}

app.get('/a/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const meta = await getMeta(slug);
    if (!meta) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    // The admin panel's preview/edit frames arrive with a 90-second, single-slug token from
    // the Worker (only for people allowed to see this artifact). A valid one does exactly what
    // a correct password does, then redirects to the clean URL so the token is never left in
    // the address bar; an invalid or expired one falls through to the normal gate below.
    const previewToken = c.req.query(PREVIEW_PARAM);
    let tokenSeen = false;
    if (previewToken !== undefined) {
        tokenSeen = true;
        if (meta.visibility === 'private' && await verifyPreviewToken(previewToken, slug, process.env.JWT_SECRET)) {
            const select = c.req.query(SELECT_MODE_PARAM) === '1' ? `?${SELECT_MODE_PARAM}=1` : '';
            return new Response(null, {
                status: 303,
                headers: {
                    'Location': `/a/${encodeURIComponent(slug)}${select}`,
                    'Set-Cookie': unlockCookie(slug),
                    'Referrer-Policy': 'no-referrer',
                    'Cache-Control': 'no-store',
                },
            });
        }
    }

    if (meta.visibility === 'private' && !isUnlocked(c, slug)) {
        // Serve the prompt with HTTP 200 so OpenGraph crawlers (iMessage/Slack/X)
        // honor the og:image meta. Content is still gated — the artifact bytes
        // are not in the response body.
        return new Response(
            passwordPromptPage({ slug, name: meta.name, description: meta.description, publicBase: PUBLIC_BASE, select: c.req.query(SELECT_MODE_PARAM) === '1' }),
            {
                status: 200,
                headers: {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'X-Robots-Tag': 'noindex',
                    ...(tokenSeen ? { 'Referrer-Policy': 'no-referrer' } : {}),
                },
            }
        );
    }

    if (meta.kind === RECIPE_KIND) {
        // Checked again on the way out, not only on write: the chart's numbers go into style
        // attributes, and a file that reached disk some other way must not render unchecked.
        const recipe = await readStoredRecipe(slug, meta);
        if (!recipe) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        const html = injectOgMeta(
            renderRecipe(await recipeTemplate(), recipe, { url: `${PUBLIC_BASE}/a/${slug}`, description: meta.description, indexUrl: RECIPES_INDEX_URL }),
            meta,
        );
        return new Response(html, {
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                // Short: a template edit has to reach every recipe quickly.
                'Cache-Control': meta.visibility === 'private' ? 'private, no-store' : 'public, max-age=60',
                'X-Artifact-Slug': slug,
            },
        });
    }

    const file = await getFile(slug, meta.filename);
    const cacheControl = meta.visibility === 'private' ? 'private, no-store' : 'public, max-age=300';
    const normType = normalizeMimeType(meta.type);

    if (normType === 'text/html') {
        let injected = injectOgMeta(file.toString('utf-8'), meta);
        // The admin edit-mode frame asks for the select helper. Never cached:
        // the plain URL and the select URL must not share a cache entry.
        const select = c.req.query(SELECT_MODE_PARAM) === '1';
        if (select) injected = injectSelectHelper(injected);
        return new Response(injected, {
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': select ? 'no-store' : cacheControl,
                'X-Artifact-Slug': slug,
                // Only the admin panel may frame the select-mode page.
                ...(select ? { 'Content-Security-Policy': `frame-ancestors ${CORS_ORIGINS.join(' ')}` } : {}),
            },
        });
    }

    return new Response(file, {
        headers: {
            'Content-Type': normType,
            'Content-Disposition': `inline; filename="${meta.filename}"`,
            'Cache-Control': cacheControl,
            'X-Artifact-Slug': slug,
        },
    });
});

app.get('/raw/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const meta = await getMeta(slug);
    if (!meta) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    if (meta.visibility === 'private' && !isUnlocked(c, slug)) {
        // Don't render a prompt for raw downloads — point the visitor at the gated viewer.
        return c.redirect(`/a/${encodeURIComponent(slug)}`, 302);
    }

    const file = await getFile(slug, meta.filename);
    return new Response(file, {
        headers: {
            'Content-Type': normalizeMimeType(meta.type),
            'Content-Disposition': `attachment; filename="${meta.filename}"`,
            'Cache-Control': meta.visibility === 'private' ? 'private, no-store' : 'public, max-age=300',
        },
    });
});

// Password gate — verifies the password and sets a slug-scoped signed cookie.
app.post('/unlock/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const meta = await getMeta(slug);
    if (!meta || meta.visibility !== 'private' || !meta.passwordHash) {
        return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    let password = '';
    try {
        const form = await c.req.formData();
        password = ((form.get('password') as string | null) || '').slice(0, 200);
    } catch {
        return new Response(
            passwordPromptPage({ slug, name: meta.name, description: meta.description, publicBase: PUBLIC_BASE, error: 'Invalid form submission' }),
            {
                status: 400,
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }
        );
    }

    const ok = password.length > 0 && (await Bun.password.verify(password, meta.passwordHash));
    if (!ok) {
        return new Response(
            passwordPromptPage({ slug, name: meta.name, description: meta.description, publicBase: PUBLIC_BASE, error: 'Incorrect password.', select: c.req.query(SELECT_MODE_PARAM) === '1' }),
            {
                status: 401,
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }
        );
    }

    const select = c.req.query(SELECT_MODE_PARAM) === '1' ? `?${SELECT_MODE_PARAM}=1` : '';
    return new Response(null, {
        status: 303,
        headers: {
            'Location': `/a/${encodeURIComponent(slug)}${select}`,
            'Set-Cookie': unlockCookie(slug),
        },
    });
});

// ---------------------------------------------------------------------------
// AI Library — prompts + skills. No private/password concept: every read
// here is public. Only create/edit/delete require auth (via the Worker bridge).
// ---------------------------------------------------------------------------

function publicLibraryView(
    m: LibraryItemMeta,
    content: { promptText?: string; skillMd?: string; resources?: ResourceFile[] }
) {
    return {
        slug: m.slug,
        kind: m.kind,
        name: m.name,
        description: m.description,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        url: `${PUBLIC_BASE}/library/${m.slug}`,
        ogImage: `${PUBLIC_BASE}/og/library/${m.slug}.png`,
        promptText: content.promptText,
        skillMd: content.skillMd,
        // Resources aren't sensitive — the skill's own zip download already exposes
        // these same files publicly, so including them here lets the admin edit
        // form pre-populate the resource rows from a single list fetch.
        resources: content.resources,
        downloadUrls: m.kind === 'prompt'
            ? { txt: `${PUBLIC_BASE}/raw/library/${m.slug}.txt`, md: `${PUBLIC_BASE}/raw/library/${m.slug}.md` }
            : { zip: `${PUBLIC_BASE}/raw/library/${m.slug}.zip` },
    };
}

/** Validates + sanitizes a skill's resource-row array; throws a Response on the first bad row. */
function parseSkillResources(input: unknown, existingSkillMdBytes: number): ResourceFile[] {
    const rows = Array.isArray(input) ? input : [];
    const resources: ResourceFile[] = [];
    let totalBytes = existingSkillMdBytes;
    for (const r of rows as any[]) {
        const folder = String(r?.folder || '');
        if (!isResourceFolder(folder)) {
            throw new Response(JSON.stringify({ error: `invalid resource folder: ${folder}` }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        const filename = String(r?.filename || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
        if (!filename || filename.startsWith('.')) {
            throw new Response(JSON.stringify({ error: 'invalid resource filename' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
        }
        const content = String(r?.content || '');
        const bytes = Buffer.byteLength(content, 'utf-8');
        if (bytes > LIBRARY_MAX_RESOURCE_BYTES) {
            throw new Response(JSON.stringify({ error: `resource "${filename}" too large (max ${LIBRARY_MAX_RESOURCE_BYTES} bytes)` }), { status: 413, headers: { 'Content-Type': 'application/json' } });
        }
        totalBytes += bytes;
        if (totalBytes > LIBRARY_MAX_SKILL_TOTAL_BYTES) {
            throw new Response(JSON.stringify({ error: `skill payload too large (max ${LIBRARY_MAX_SKILL_TOTAL_BYTES} bytes total)` }), { status: 413, headers: { 'Content-Type': 'application/json' } });
        }
        resources.push({ folder, filename, content });
    }
    return resources;
}

app.get('/api/library/list', async (c) => {
    const metas = await listAllLibraryItems();
    const items = await Promise.all(metas.map(async (m) => (
        m.kind === 'prompt'
            ? publicLibraryView(m, { promptText: await getPromptText(m.slug) })
            : publicLibraryView(m, { skillMd: await getSkillMd(m.slug), resources: await listSkillResources(m.slug) })
    )));
    return c.json({ items });
});

app.post('/api/library', requireAuth, async (c) => {
    let body: any;
    try {
        body = await c.req.json();
    } catch {
        return c.json({ error: 'invalid JSON body' }, 400);
    }

    if (body.kind !== 'prompt' && body.kind !== 'skill') {
        return c.json({ error: 'kind must be "prompt" or "skill"' }, 400);
    }
    const kind: LibraryKind = body.kind;

    let slug = String(body.slug || '').trim().toLowerCase();
    if (!slug) slug = suggestFromFilename(String(body.name || kind));
    if (!isValidSlug(slug)) {
        return c.json(
            { error: 'invalid slug — use 3-60 chars of [a-z0-9-], must start and end with alphanumeric' },
            400
        );
    }
    const name = String(body.name || '').slice(0, 200);
    if (!name) return c.json({ error: 'name is required' }, 400);

    const now = new Date().toISOString();

    if (kind === 'prompt') {
        const promptText = String(body.promptText || '');
        if (Buffer.byteLength(promptText, 'utf-8') > LIBRARY_MAX_BODY_BYTES) {
            return c.json({ error: `prompt text too large (max ${LIBRARY_MAX_BODY_BYTES} bytes)` }, 413);
        }
        const meta: LibraryItemMeta = { slug, kind, name, createdAt: now, updatedAt: now };
        try {
            await createLibraryItem(meta, { promptText });
        } catch (e) {
            if (e instanceof SlugTakenError) return c.json({ error: 'slug already in use' }, 409);
            throw e;
        }
        queueMicrotask(async () => {
            try {
                const png = await renderOg(meta.name, 'mncoleman · Prompt', meta.description);
                await saveLibraryOg(slug, png);
                await updateLibraryMeta(slug, { ...meta, ogVersion: OG_VERSION });
            } catch (e) {
                console.error('[library-og] render failed:', e);
            }
        });
        return c.json({ ok: true, item: publicLibraryView(meta, { promptText }) }, 201);
    }

    // kind === 'skill'
    const description = String(body.description || '').slice(0, 1024);
    if (!description) return c.json({ error: 'description is required for skills' }, 400);
    const skillBodyMd = String(body.skillBodyMd || '');
    if (Buffer.byteLength(skillBodyMd, 'utf-8') > LIBRARY_MAX_BODY_BYTES) {
        return c.json({ error: `SKILL.md body too large (max ${LIBRARY_MAX_BODY_BYTES} bytes)` }, 413);
    }

    let resources: ResourceFile[];
    try {
        resources = parseSkillResources(body.resources, Buffer.byteLength(skillBodyMd, 'utf-8'));
    } catch (e) {
        if (e instanceof Response) return e;
        throw e;
    }

    const meta: LibraryItemMeta = { slug, kind, name, description, createdAt: now, updatedAt: now };
    try {
        await createLibraryItem(meta, { skillBodyMd, resources });
    } catch (e) {
        if (e instanceof SlugTakenError) return c.json({ error: 'slug already in use' }, 409);
        throw e;
    }

    queueMicrotask(async () => {
        try {
            const png = await renderOg(meta.name, 'mncoleman · Skill', meta.description);
            await saveLibraryOg(slug, png);
            await updateLibraryMeta(slug, { ...meta, ogVersion: OG_VERSION });
        } catch (e) {
            console.error('[library-og] render failed:', e);
        }
        try {
            const zip = await buildSkillZip(slug);
            await saveSkillZip(slug, zip);
        } catch (e) {
            console.error('[library-zip] build failed:', e);
        }
    });

    const skillMd = await getSkillMd(slug);
    return c.json({ ok: true, item: publicLibraryView(meta, { skillMd, resources: await listSkillResources(slug) }) }, 201);
});

// Edit an existing library item. JSON body; all fields optional (partial update).
app.patch('/api/library/:slug', requireAuth, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return c.json({ error: 'invalid slug' }, 400);
    const existing = await getLibraryMeta(slug);
    if (!existing) return c.json({ error: 'not found' }, 404);

    let body: any;
    try {
        body = await c.req.json();
    } catch {
        return c.json({ error: 'invalid JSON body' }, 400);
    }

    const next: LibraryItemMeta = { ...existing, updatedAt: new Date().toISOString() };
    // Name *and* description are both rendered onto the OG card now, so either
    // one changing invalidates it.
    let ogChanged = false;
    let skillAffected = false;

    if (typeof body.name === 'string') {
        const v = body.name.slice(0, 200);
        if (v && v !== next.name) { next.name = v; ogChanged = true; }
    }

    if (existing.kind === 'prompt') {
        if (typeof body.promptText === 'string') {
            if (Buffer.byteLength(body.promptText, 'utf-8') > LIBRARY_MAX_BODY_BYTES) {
                return c.json({ error: `prompt text too large (max ${LIBRARY_MAX_BODY_BYTES} bytes)` }, 413);
            }
            await replacePromptText(slug, body.promptText);
        }
    } else {
        let descriptionChanged = false;
        if (typeof body.description === 'string') {
            const d = body.description.slice(0, 1024);
            if (!d) return c.json({ error: 'description is required for skills' }, 400);
            if (d !== next.description) { next.description = d; descriptionChanged = true; ogChanged = true; }
        }

        if (typeof body.skillBodyMd === 'string') {
            if (Buffer.byteLength(body.skillBodyMd, 'utf-8') > LIBRARY_MAX_BODY_BYTES) {
                return c.json({ error: `SKILL.md body too large (max ${LIBRARY_MAX_BODY_BYTES} bytes)` }, 413);
            }
            await writeSkillBody(slug, next, body.skillBodyMd);
            skillAffected = true;
        } else if (descriptionChanged) {
            // Description changed but the body wasn't resent — re-stamp the frontmatter
            // on the existing body so SKILL.md stays internally consistent.
            const currentBody = await getSkillBody(slug);
            await writeSkillBody(slug, next, currentBody);
            skillAffected = true;
        }

        if (Array.isArray(body.resources)) {
            let resources: ResourceFile[];
            try {
                resources = parseSkillResources(body.resources, Buffer.byteLength(await getSkillMd(slug), 'utf-8'));
            } catch (e) {
                if (e instanceof Response) return e;
                throw e;
            }
            await reconcileSkillResources(slug, resources);
            skillAffected = true;
        }
    }

    await updateLibraryMeta(slug, next);

    if (ogChanged) {
        queueMicrotask(async () => {
            try {
                const png = await renderOg(next.name, next.kind === 'prompt' ? 'mncoleman · Prompt' : 'mncoleman · Skill', next.description);
                await saveLibraryOg(slug, png);
                await updateLibraryMeta(slug, { ...next, ogVersion: OG_VERSION });
            } catch (e) {
                console.error('[library-og] re-render failed:', e);
            }
        });
    }
    if (next.kind === 'skill' && skillAffected) {
        queueMicrotask(async () => {
            try {
                const zip = await buildSkillZip(slug);
                await saveSkillZip(slug, zip);
            } catch (e) {
                console.error('[library-zip] rebuild failed:', e);
            }
        });
    }

    const content = next.kind === 'prompt'
        ? { promptText: await getPromptText(slug) }
        : { skillMd: await getSkillMd(slug), resources: await listSkillResources(slug) };
    return c.json({ ok: true, item: publicLibraryView(next, content) });
});

app.delete('/api/library/:slug', requireAuth, async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return c.json({ error: 'invalid slug' }, 400);
    if (!(await libraryItemExists(slug))) return c.json({ error: 'not found' }, 404);
    await removeLibraryItem(slug);
    return c.json({ ok: true });
});

app.get('/og/library/:filename', async (c) => {
    const filename = c.req.param('filename');
    const m = filename.match(/^([a-z0-9][a-z0-9-]{0,59})\.png$/);
    if (!m) return c.notFound();
    const slug = m[1];
    let png = await getLibraryOg(slug);

    // Same lazy upgrade as the artifact card above.
    const meta = await getLibraryMeta(slug);
    if (meta && meta.ogVersion !== OG_VERSION) {
        try {
            png = await renderOg(
                meta.name,
                meta.kind === 'prompt' ? 'mncoleman · Prompt' : 'mncoleman · Skill',
                meta.description
            );
            await saveLibraryOg(slug, png);
            await updateLibraryMeta(slug, { ...meta, ogVersion: OG_VERSION });
        } catch (e) {
            console.error('[library-og] lazy re-render failed:', e);
        }
    }

    if (!png) return c.notFound();
    return new Response(png, {
        headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=86400',
        },
    });
});

app.get('/raw/library/:slugext', async (c) => {
    const slugext = c.req.param('slugext');
    const m = slugext.match(/^([a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])?)\.(txt|md|zip)$/);
    if (!m) return c.notFound();
    const [, slug, ext] = m;
    const meta = await getLibraryMeta(slug);
    if (!meta) return c.notFound();

    if (ext === 'zip') {
        if (meta.kind !== 'skill') return c.notFound();
        let zip = await getSkillZip(slug);
        if (!zip) {
            // Lazy-build-on-miss — a stale/missing cache shouldn't fail a manual download click.
            zip = await buildSkillZip(slug);
            await saveSkillZip(slug, zip);
        }
        return new Response(zip, {
            headers: {
                'Content-Type': 'application/zip',
                'Content-Disposition': `attachment; filename="${slug}.zip"`,
                'Cache-Control': 'no-store',
            },
        });
    }

    if (meta.kind !== 'prompt') return c.notFound();
    const text = await getPromptText(slug);
    return new Response(text, {
        headers: {
            'Content-Type': ext === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${slug}.${ext}"`,
            'Cache-Control': 'public, max-age=300',
        },
    });
});

app.get('/library/:slug', async (c) => {
    const slug = c.req.param('slug');
    if (!isValidSlug(slug)) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    const meta = await getLibraryMeta(slug);
    if (!meta) return new Response(notFoundPage(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

    const content = meta.kind === 'prompt' ? await getPromptText(slug) : await getSkillMd(slug);
    const html = libraryDetailsPage({
        slug,
        kind: meta.kind,
        name: meta.name,
        description: meta.description,
        content,
        publicBase: PUBLIC_BASE,
        createdAt: meta.createdAt,
    });
    return new Response(html, {
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
        },
    });
});

registerCollabRoutes(app);

// Favicon: redirect to mncoleman.com's so artifact pages and direct visits look on-brand.
app.get('/favicon.ico', (c) => c.redirect(SITE_FAVICON_ICO, 302));
app.get('/icon.svg', (c) => c.redirect(SITE_FAVICON_SVG, 302));

// Root: send people to the listings page on the main site.
app.get('/', (c) => c.redirect(ROOT_REDIRECT, 302));

// Catch-all: animated 404.
app.notFound(() =>
    new Response(notFoundPage(), {
        status: 404,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
);

const port = parseInt(process.env.PORT || '7878', 10);
Bun.serve({ port, fetch: app.fetch, idleTimeout: 60 });
console.log(`[artifacts] listening on :${port} (storage=${process.env.STORAGE_ROOT || '/srv/artifacts'})`);
