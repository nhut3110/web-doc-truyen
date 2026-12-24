import { ArrowLeft, Books, GearSix } from "@phosphor-icons/react/dist/ssr";
import Link from "next/link";

export function WorkspaceNav({ active, readerHref }: { active?: "library" | "settings"; readerHref?: string }) {
  return (
    <nav className="workspace-nav" aria-label="Điều hướng chính">
      <Link className="workspace-brand" href="/" aria-current={active === "library" ? "page" : undefined}>
        <Books size={22} weight="duotone" aria-hidden="true" />
        <span>Tàng Thư Các</span>
      </Link>
      <div className="workspace-nav__links">
        {readerHref && readerHref !== "/" && <Link href={readerHref}><ArrowLeft size={17} aria-hidden="true" /> Đọc tiếp</Link>}
        <Link href="/settings" aria-current={active === "settings" ? "page" : undefined}><GearSix size={18} aria-hidden="true" /> Cài đặt</Link>
      </div>
    </nav>
  );
}
