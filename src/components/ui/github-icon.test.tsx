import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { GithubIcon } from './github-icon'

describe('GithubIcon', () => {
  it('renders as a Lucide icon and honours the size prop', () => {
    const { container } = render(<GithubIcon size={18} />)
    const svg = container.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg?.getAttribute('width')).toBe('18')
    expect(svg?.querySelectorAll('path')).toHaveLength(2)
  })
})
