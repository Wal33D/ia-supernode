import { useEffect, useMemo, useState } from 'react';
import {
  searchBooks,
  getBook,
  listWishlist,
  addToWishlist,
  removeFromWishlist,
  login as apiLogin,
  logout as apiLogout,
  isUnauthorized,
  type BookSummary,
  type BookDetail,
} from './api';

type View = 'search' | 'wishlist';

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [view, setView] = useState<View>('search');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [results, setResults] = useState<BookSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [openBook, setOpenBook] = useState<BookDetail | null>(null);
  const [wishlist, setWishlist] = useState<BookSummary[]>([]);
  const wishlistIds = useMemo(() => new Set(wishlist.map((b) => b.identifier)), [wishlist]);

  // Debounce search input
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 350);
    return () => clearTimeout(t);
  }, [query]);

  // Probe auth on mount via a wishlist GET; works whether auth is enabled or not
  useEffect(() => {
    (async () => {
      const r = await listWishlist();
      if (isUnauthorized(r)) {
        setAuthed(false);
      } else {
        setAuthed(true);
        setWishlist(r.books);
      }
    })();
  }, []);

  // Run search when debounced query changes
  useEffect(() => {
    if (!authed) return;
    if (view !== 'search') return;
    if (!debouncedQuery) {
      setResults([]);
      setTotal(0);
      return;
    }
    let cancelled = false;
    setSearching(true);
    (async () => {
      const r = await searchBooks(debouncedQuery);
      if (cancelled) return;
      if (isUnauthorized(r)) {
        setAuthed(false);
        return;
      }
      setResults(r.books);
      setTotal(r.total);
      setSearching(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, authed, view]);

  if (authed === null) return <Splash />;
  if (!authed) return <Login onAuthed={() => setAuthed(true)} />;

  const visible = view === 'search' ? results : wishlist;

  return (
    <div className="min-h-screen flex flex-col">
      <Header
        view={view}
        onView={setView}
        wishlistCount={wishlist.length}
        onLogout={async () => {
          await apiLogout();
          setAuthed(false);
        }}
      />
      <main className="flex-1 max-w-7xl w-full mx-auto px-6 pt-2 pb-24">
        {view === 'search' && (
          <SearchBar
            query={query}
            setQuery={setQuery}
            total={total}
            searching={searching}
          />
        )}
        {view === 'wishlist' && (
          <h2 className="font-serif text-3xl mb-6 text-ink-100">
            Your wishlist <span className="text-ink-500 text-xl">· {wishlist.length}</span>
          </h2>
        )}
        <BookGrid
          books={visible}
          wishlistIds={wishlistIds}
          onOpen={async (id) => {
            const r = await getBook(id);
            if (isUnauthorized(r)) return setAuthed(false);
            setOpenBook(r.book);
          }}
          onToggleWishlist={async (b) => {
            if (wishlistIds.has(b.identifier)) {
              const r = await removeFromWishlist(b.identifier);
              if (isUnauthorized(r)) return setAuthed(false);
              setWishlist((cur) => cur.filter((x) => x.identifier !== b.identifier));
            } else {
              const r = await addToWishlist(b.identifier);
              if (isUnauthorized(r)) return setAuthed(false);
              setWishlist((cur) => [b, ...cur]);
            }
          }}
        />
        {!searching && view === 'search' && debouncedQuery && results.length === 0 && (
          <Empty hint={`No EPUB or PDF results for "${debouncedQuery}"`} />
        )}
        {view === 'wishlist' && wishlist.length === 0 && (
          <Empty hint="No saved books yet. Search and tap the bookmark to save one." />
        )}
      </main>
      {openBook && (
        <BookSheet
          book={openBook}
          inWishlist={wishlistIds.has(openBook.identifier)}
          onClose={() => setOpenBook(null)}
          onToggleWishlist={async () => {
            if (wishlistIds.has(openBook.identifier)) {
              await removeFromWishlist(openBook.identifier);
              setWishlist((cur) => cur.filter((x) => x.identifier !== openBook.identifier));
            } else {
              await addToWishlist(openBook.identifier);
              setWishlist((cur) => [openBook, ...cur]);
            }
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- subviews

function Splash() {
  return (
    <div className="min-h-screen flex items-center justify-center text-ink-300">
      <div className="text-sm tracking-widest uppercase">archive · books</div>
    </div>
  );
}

function Login({ onAuthed }: { onAuthed: () => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="min-h-screen flex items-center justify-center px-6">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr(null);
          const r = await apiLogin(pw);
          setBusy(false);
          if ('error' in r) setErr(r.error);
          else onAuthed();
        }}
        className="w-full max-w-sm"
      >
        <h1 className="font-serif text-5xl mb-2 text-ink-100">archive</h1>
        <p className="text-ink-500 mb-8">A quiet shelf, just for you.</p>
        <input
          type="password"
          autoFocus
          placeholder="password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          className="w-full bg-ink-900 border border-ink-700 rounded-lg px-4 py-3 text-ink-100 outline-none focus:border-accent transition"
        />
        {err && <div className="text-sm text-red-400 mt-3">{err}</div>}
        <button
          type="submit"
          disabled={busy || pw.length === 0}
          className="w-full mt-4 bg-accent hover:bg-accent-dark text-ink-950 font-medium rounded-lg py-3 transition disabled:opacity-50"
        >
          {busy ? '...' : 'open the shelf'}
        </button>
      </form>
    </div>
  );
}

function Header({
  view,
  onView,
  wishlistCount,
  onLogout,
}: {
  view: View;
  onView: (v: View) => void;
  wishlistCount: number;
  onLogout: () => void;
}) {
  return (
    <header className="sticky top-0 z-10 bg-ink-950/85 backdrop-blur border-b border-ink-800">
      <div className="max-w-7xl mx-auto px-6 py-4 flex items-center gap-6">
        <h1 className="font-serif text-2xl text-ink-100 tracking-tight">archive</h1>
        <nav className="flex gap-1">
          <NavTab active={view === 'search'} onClick={() => onView('search')}>
            Search
          </NavTab>
          <NavTab active={view === 'wishlist'} onClick={() => onView('wishlist')}>
            Wishlist
            {wishlistCount > 0 && (
              <span className="ml-2 text-xs text-accent">{wishlistCount}</span>
            )}
          </NavTab>
        </nav>
        <button
          onClick={onLogout}
          className="ml-auto text-sm text-ink-500 hover:text-ink-300"
        >
          sign out
        </button>
      </div>
    </header>
  );
}

function NavTab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-1.5 text-sm rounded-md transition ${
        active ? 'bg-ink-800 text-ink-100' : 'text-ink-300 hover:text-ink-100'
      }`}
    >
      {children}
    </button>
  );
}

function SearchBar({
  query,
  setQuery,
  total,
  searching,
}: {
  query: string;
  setQuery: (q: string) => void;
  total: number;
  searching: boolean;
}) {
  return (
    <div className="py-8">
      <input
        type="text"
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search by title, author, subject..."
        className="w-full bg-ink-900 border border-ink-800 rounded-xl px-5 py-4 text-lg text-ink-100 outline-none focus:border-accent transition"
      />
      <div className="text-xs text-ink-500 mt-2 h-4">
        {searching && '...'}
        {!searching && query && total > 0 && `${total.toLocaleString()} books available`}
      </div>
    </div>
  );
}

function BookGrid({
  books,
  wishlistIds,
  onOpen,
  onToggleWishlist,
}: {
  books: BookSummary[];
  wishlistIds: Set<string>;
  onOpen: (id: string) => void;
  onToggleWishlist: (b: BookSummary) => void;
}) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-x-6 gap-y-10">
      {books.map((b) => (
        <BookCard
          key={b.identifier}
          book={b}
          inWishlist={wishlistIds.has(b.identifier)}
          onOpen={() => onOpen(b.identifier)}
          onToggleWishlist={() => onToggleWishlist(b)}
        />
      ))}
    </div>
  );
}

function BookCard({
  book,
  inWishlist,
  onOpen,
  onToggleWishlist,
}: {
  book: BookSummary;
  inWishlist: boolean;
  onOpen: () => void;
  onToggleWishlist: () => void;
}) {
  const [imgErr, setImgErr] = useState(false);
  return (
    <div className="group flex flex-col">
      <button
        onClick={onOpen}
        className="relative aspect-[2/3] bg-ink-800 rounded-md overflow-hidden ring-1 ring-ink-700 hover:ring-accent transition shadow-lg shadow-black/30"
      >
        {!imgErr && (
          <img
            src={book.cover}
            alt={book.title}
            loading="lazy"
            onError={() => setImgErr(true)}
            className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition duration-300"
          />
        )}
        {imgErr && (
          <div className="absolute inset-0 flex items-center justify-center text-center font-serif text-ink-300 px-4 text-sm">
            {book.title}
          </div>
        )}
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleWishlist();
          }}
          aria-label={inWishlist ? 'remove from wishlist' : 'add to wishlist'}
          className={`absolute top-2 right-2 w-8 h-8 rounded-full flex items-center justify-center transition ${
            inWishlist
              ? 'bg-accent text-ink-950'
              : 'bg-ink-950/70 text-ink-300 opacity-0 group-hover:opacity-100 hover:text-accent'
          }`}
        >
          <BookmarkIcon filled={inWishlist} />
        </button>
      </button>
      <div className="mt-3 px-1">
        <div className="font-serif text-base text-ink-100 leading-tight line-clamp-2">
          {book.title}
        </div>
        {book.author && (
          <div className="text-xs text-ink-300 mt-1 line-clamp-1">{book.author}</div>
        )}
        {book.year && <div className="text-xs text-ink-500 mt-0.5">{book.year}</div>}
      </div>
    </div>
  );
}

function BookSheet({
  book,
  inWishlist,
  onClose,
  onToggleWishlist,
}: {
  book: BookDetail;
  inWishlist: boolean;
  onClose: () => void;
  onToggleWishlist: () => Promise<void>;
}) {
  return (
    <div
      className="fixed inset-0 z-20 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-6"
      onClick={onClose}
    >
      <div
        className="bg-ink-900 border border-ink-800 rounded-t-2xl sm:rounded-2xl max-w-3xl w-full max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col sm:flex-row gap-6 p-6">
          <div className="w-40 sm:w-48 flex-shrink-0 mx-auto sm:mx-0">
            <div className="aspect-[2/3] bg-ink-800 rounded-md overflow-hidden ring-1 ring-ink-700 shadow-lg">
              <img src={book.cover} alt={book.title} className="w-full h-full object-cover" />
            </div>
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-serif text-2xl text-ink-100 leading-tight">{book.title}</h2>
            {book.author && <div className="text-ink-300 mt-1">{book.author}</div>}
            {book.year && <div className="text-ink-500 text-sm mt-0.5">{book.year}</div>}
            {book.description && (
              <p className="text-sm text-ink-300 mt-4 leading-relaxed line-clamp-[12]">
                {book.description}
              </p>
            )}
            <div className="mt-6 flex flex-wrap gap-3">
              {book.downloads.map((d) => (
                <a
                  key={d.format}
                  href={d.url}
                  className="bg-accent hover:bg-accent-dark text-ink-950 font-medium rounded-lg px-4 py-2.5 inline-flex items-center gap-2 transition"
                >
                  <DownloadIcon />
                  Download {d.label}
                  {d.size && <span className="text-xs opacity-70">({fmtSize(d.size)})</span>}
                </a>
              ))}
              <button
                onClick={onToggleWishlist}
                className={`rounded-lg px-4 py-2.5 inline-flex items-center gap-2 transition ${
                  inWishlist
                    ? 'bg-ink-700 text-ink-100'
                    : 'border border-ink-700 text-ink-300 hover:text-accent hover:border-accent'
                }`}
              >
                <BookmarkIcon filled={inWishlist} />
                {inWishlist ? 'Saved' : 'Save'}
              </button>
            </div>
            <button
              onClick={onClose}
              className="mt-6 text-sm text-ink-500 hover:text-ink-300"
            >
              close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Empty({ hint }: { hint: string }) {
  return (
    <div className="text-center py-24 text-ink-500 text-sm">{hint}</div>
  );
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

// ---------------------------------------------------------------- icons

function BookmarkIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}
