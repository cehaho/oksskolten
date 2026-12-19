import type { ComponentPropsWithRef } from 'react'
import type { LucideIcon } from 'lucide-react'

// Extra button props (and the ref) are forwarded so the item can be the
// trigger of a context menu.
interface SidebarNavItemProps extends Omit<ComponentPropsWithRef<'button'>, 'onClick' | 'className' | 'children'> {
  icon: LucideIcon
  label: string
  selected?: boolean
  badge?: React.ReactNode
  onClick: () => void
  className?: string
  children?: React.ReactNode
}

export function SidebarNavItem({ icon: Icon, label, selected, badge, onClick, className, children, ...rest }: SidebarNavItemProps) {
  return (
    <button
      {...rest}
      onClick={onClick}
      className={`w-full text-left px-2 py-1.5 rounded-lg text-sm flex items-center justify-between outline-hidden transition-colors hover:bg-hover-sidebar ${
        selected ? 'font-medium text-accent' : (className ?? 'text-text')
      }`}
    >
      <div className="flex items-center gap-2">
        <Icon size={16} strokeWidth={1.5} />
        <span>{label}</span>
      </div>
      {badge}
      {children}
    </button>
  )
}
