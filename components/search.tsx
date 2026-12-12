'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Search as SearchIcon, X, MessageSquareText, ChefHat } from 'lucide-react';
import { SquarePenIcon } from '@/components/ui/square-pen';
import { FolderCodeIcon } from '@/components/ui/folder-code';
import { BookmarkIcon } from '@/components/ui/bookmark';
import { FileTextIcon } from '@/components/ui/file-text';
import { ResumeIcon } from '@/components/ui/resume-icon';
import { cn, inAdminShell } from '@/lib/utils';
import { createPortal } from 'react-dom';

interface AnimatedIconHandle {
    startAnimation: () => void;
    stopAnimation: () => void;
}

type SearchType = 'blog' | 'project' | 'resource' | 'resume' | 'artifact' | 'recipe' | 'ai';

const ARTIFACTS_API = process.env.NEXT_PUBLIC_ARTIFACTS_API_URL || 'https://artifacts.mncoleman.com';

interface LiveArtifact {
    id: string;
    name: string;
    description?: string;
    url?: string;
    kind?: string;
    folder?: string;
    category?: string;
    tags?: string[];
}

/**
 * Instant artifacts and recipes live on the artifact service, not in the build-time index,
 * so they are fetched once when search first opens. Same public list /artifacts and /recipes use.
 */
function toSearchItems(rows: LiveArtifact[]): SearchItem[] {
    return rows.filter(a => a && a.id && a.name).map(a => {
        const recipe = a.kind === 'recipe';
        return {
            id: `live-${a.id}`,
            title: a.name,
            description: a.description || '',
            url: a.url || `${ARTIFACTS_API}/a/${a.id}`,
            type: recipe ? 'recipe' as const : 'artifact' as const,
            metadata: [a.category, a.folder, ...(a.tags || [])].filter((m): m is string => !!m),
        };
    });
}

function TypeIcon({ type, iconRef, size = 16 }: {
    type: SearchType;
    iconRef?: React.Ref<AnimatedIconHandle>;
    size?: number;
}) {
    switch (type) {
        case 'blog': return <SquarePenIcon ref={iconRef} size={size} />;
        case 'project': return <FolderCodeIcon ref={iconRef} size={size} />;
        case 'resource': return <BookmarkIcon ref={iconRef} size={size} />;
        case 'artifact': return <FileTextIcon ref={iconRef} size={size} />;
        case 'recipe': return <ChefHat size={size} />;
        case 'resume': return <ResumeIcon size={size} strokeWidth={2} />;
        case 'ai': return <MessageSquareText size={size} />;
    }
}

function SearchResultRow({ item, index, isSelected, onSelect, onHover }: {
    item: SearchItem;
    index: number;
    isSelected: boolean;
    onSelect: () => void;
    onHover: (index: number) => void;
}) {
    const iconRef = useRef<AnimatedIconHandle>(null);
    return (
        <button
            onClick={onSelect}
            onMouseEnter={() => {
                onHover(index);
                iconRef.current?.startAnimation();
            }}
            onMouseLeave={() => iconRef.current?.stopAnimation()}
            className={cn(
                "w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors",
                isSelected ? "bg-accent text-accent-foreground" : "hover:bg-muted/50"
            )}
        >
            <div className={cn(
                "p-1.5 rounded-md",
                isSelected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
            )}>
                <TypeIcon type={item.type} iconRef={iconRef} />
            </div>
            <div className="flex-1 min-w-0">
                <div className="font-medium text-sm truncate">{item.title}</div>
                <div className="text-xs text-muted-foreground truncate">{item.description}</div>
            </div>
            <div className="text-[10px] uppercase tracking-wider text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                {item.type}
            </div>
        </button>
    );
}

function QuickLinkButton({ label, type, onClick }: {
    label: string;
    type: SearchType;
    onClick: () => void;
}) {
    const iconRef = useRef<AnimatedIconHandle>(null);
    return (
        <button
            onClick={onClick}
            onMouseEnter={() => iconRef.current?.startAnimation()}
            onMouseLeave={() => iconRef.current?.stopAnimation()}
            className="flex items-center gap-2 px-3 py-2 rounded-lg bg-muted/30 hover:bg-muted transition-colors text-sm text-left"
        >
            <TypeIcon type={type} iconRef={iconRef} />
            {label}
        </button>
    );
}

export interface SearchItem {
    id: string;
    title: string;
    description: string;
    content?: string;
    url: string;
    type: 'blog' | 'project' | 'resource' | 'resume' | 'artifact' | 'recipe';
    metadata?: string[];
}

interface SearchProps {
    items: SearchItem[];
}

export function Search({ items }: SearchProps) {
    const [isOpen, setIsOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [mounted, setMounted] = useState(false);
    const router = useRouter();
    const inputRef = useRef<HTMLInputElement>(null);
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const [liveItems, setLiveItems] = useState<SearchItem[]>([]);
    const liveRequested = useRef(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    useEffect(() => {
        if (!isOpen || liveRequested.current) return;
        liveRequested.current = true;
        fetch(`${ARTIFACTS_API}/api/list`, { cache: 'no-store' })
            .then(r => (r.ok ? r.json() : Promise.reject()))
            .then(d => setLiveItems(toSearchItems(d?.artifacts || [])))
            // Offline or service down: search keeps the build-time index. Retry on next open.
            .catch(() => { liveRequested.current = false; });
    }, [isOpen]);

    // A live artifact that is also in the build-time index (same title) shows once.
    const allItems = useMemo(() => {
        const staticTitles = new Set(items.filter(i => i.type === 'artifact').map(i => i.title.toLowerCase()));
        return [...items, ...liveItems.filter(i => !staticTitles.has(i.title.toLowerCase()))];
    }, [items, liveItems]);

    // Filter items based on query
    const filteredItems = useMemo(() => {
        if (!query.trim()) return [];

        const lowercaseQuery = query.toLowerCase();

        return allItems
            .map(item => {
                let score = 0;
                const titleMatch = item.title.toLowerCase().includes(lowercaseQuery);
                const tagMatch = item.metadata?.some(m => m.toLowerCase().includes(lowercaseQuery));
                const descMatch = item.description.toLowerCase().includes(lowercaseQuery);
                const contentMatch = item.content?.toLowerCase().includes(lowercaseQuery);

                if (titleMatch) score += 100;
                if (tagMatch) score += 50;
                if (descMatch) score += 20;
                if (contentMatch) score += 10;

                return { item, score };
            })
            .filter(result => result.score > 0)
            .sort((a, b) => b.score - a.score)
            .map(result => result.item)
            .slice(0, 10);
    }, [allItems, query]);

    // Handle keyboard shortcuts
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (inAdminShell()) return;
            // Toggle search with / or cmd+k/ctrl+k
            if ((e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key === 'k')) && !isOpen) {
                const activeElement = document.activeElement;
                const isInput = activeElement && (
                    activeElement.tagName === 'INPUT' ||
                    activeElement.tagName === 'TEXTAREA' ||
                    (activeElement as HTMLElement).isContentEditable
                );

                if (!isInput) {
                    e.preventDefault();
                    setIsOpen(true);
                }
            }

            if (isOpen) {
                if (e.key === 'Escape') {
                    // Marked handled so one Escape closes one thing. Blank-canvas mode
                    // also listens on the document, and without this a single press
                    // dismissed the search AND left blank mode.
                    e.preventDefault();
                    setIsOpen(false);
                } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIndex(prev => (prev + 1) % Math.max(1, filteredItems.length));
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIndex(prev => (prev - 1 + filteredItems.length) % Math.max(1, filteredItems.length));
                } else if (e.key === 'Enter' && filteredItems[selectedIndex]) {
                    e.preventDefault();
                    handleSelect(filteredItems[selectedIndex]);
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, filteredItems, selectedIndex]);

    // Focus input when opened
    useEffect(() => {
        if (isOpen) {
            setTimeout(() => inputRef.current?.focus(), 10);
            setQuery('');
            setSelectedIndex(0);
        }
    }, [isOpen]);

    const handleSelect = (item: SearchItem) => {
        // Instant artifacts and recipes are on artifacts.mncoleman.com: a full navigation.
        if (/^https?:\/\//.test(item.url)) window.location.href = item.url;
        else router.push(item.url);
        setIsOpen(false);
    };

    // data-lenis-prevent keeps the site-wide Lenis off the modal's wheel events,
    // so the results list scrolls instead of the page behind it.
    const searchModal = (
        <div data-lenis-prevent className="fixed inset-0 z-[100] flex items-start justify-center pt-[15vh] px-4 overflow-y-auto">
            {/* Backdrop */}
            <div
                className="fixed inset-0 bg-black/60 transition-opacity"
                onClick={() => setIsOpen(false)}
            />

            {/* Dialog */}
            <div className="relative w-full max-w-xl bg-card border shadow-2xl rounded-xl overflow-hidden animate-in fade-in zoom-in duration-200 mb-20">
                <div className="flex items-center border-b px-4">
                    <SearchIcon className="w-5 h-5 text-muted-foreground mr-3" />
                    <input
                        ref={inputRef}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search blogs, projects, artifacts, recipes..."
                        // The one field on the site that types out loud. See
                        // components/click-sound.tsx — every other input stays
                        // silent, because a form you have to fill in is not the
                        // place to be playing with this.
                        data-click-sound-typing
                        className="flex-1 h-12 bg-transparent outline-none text-sm"
                    />
                    {query && (
                        <button
                            onClick={() => setQuery('')}
                            className="p-1 hover:bg-muted rounded"
                        >
                            <X className="w-4 h-4 text-muted-foreground" />
                        </button>
                    )}
                </div>

                <div
                    ref={scrollContainerRef}
                    className="max-h-[60vh] overflow-y-auto p-2"
                >
                    {filteredItems.length > 0 ? (
                        <div className="space-y-1">
                            {filteredItems.map((item, index) => (
                                <SearchResultRow
                                    key={`${item.type}-${item.id}`}
                                    item={item}
                                    index={index}
                                    isSelected={index === selectedIndex}
                                    onSelect={() => handleSelect(item)}
                                    onHover={setSelectedIndex}
                                />
                            ))}
                        </div>
                    ) : query.trim() ? (
                        <div className="py-12 text-center">
                            <p className="text-sm text-muted-foreground">No results found for "{query}"</p>
                        </div>
                    ) : (
                        <div className="py-4 px-3 space-y-4">
                            <div className="text-[10px] uppercase font-bold text-muted-foreground opacity-50 px-1">Quick Links</div>
                            <div className="grid grid-cols-2 gap-2">
                                {([
                                    { label: 'Blog', path: '/blog', type: 'blog' },
                                    { label: 'Projects', path: '/projects', type: 'project' },
                                    { label: 'Resources', path: '/resources', type: 'resource' },
                                    { label: 'Artifacts', path: '/artifacts', type: 'artifact' },
                                    { label: 'Recipes', path: '/recipes', type: 'recipe' },
                                    { label: 'Resume', path: '/resume', type: 'resume' },
                                    { label: 'AI', path: '/ai', type: 'ai' },
                                ] as const).map(({ label, path, type }) => (
                                    <QuickLinkButton
                                        key={label}
                                        label={label}
                                        type={type}
                                        onClick={() => {
                                            router.push(path);
                                            setIsOpen(false);
                                        }}
                                    />
                                ))}
                            </div>
                        </div>
                    )}
                </div>

                <div className="border-t px-4 py-2 flex justify-between items-center bg-muted/20">
                    <div className="flex gap-4">
                        <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                            <kbd className="px-1 border rounded bg-background">ESC</kbd> to close
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                            <kbd className="px-1 border rounded bg-background">↵</kbd> to select
                        </div>
                    </div>
                    <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                        <SearchIcon className="w-3 h-3" /> Search mncoleman.com
                    </div>
                </div>
            </div>
        </div>
    );

    return (
        <>
            <button
                onClick={() => setIsOpen(true)}
                className="p-2 hover:bg-accent rounded-lg transition-colors flex items-center gap-2 text-muted-foreground hover:text-foreground"
                aria-label="Search"
            >
                <SearchIcon className="w-5 h-5" />
                <span className="hidden lg:inline-flex items-center justify-center w-5 h-5 text-[10px] font-bold border rounded bg-muted/50 text-muted-foreground transition-all">
                    /
                </span>
            </button>

            {isOpen && mounted && createPortal(searchModal, document.body)}
        </>
    );
}
