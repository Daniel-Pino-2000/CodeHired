import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, test } from 'vitest'
import { SkillsInput } from './SkillsInput.tsx'

// The input with its lists held in state, as the profile form does
function Harness ({ skills = [], otherSkills = [] }: { skills?: string[], otherSkills?: string[] }) {
  const [value, setValue] = useState(skills)
  const [otherValue, setOtherValue] = useState(otherSkills)
  return <SkillsInput label='Skills' value={value} onChange={setValue} otherValue={otherValue} onOtherChange={setOtherValue} />
}

const input = () => screen.getByLabelText('Skills')

describe('SkillsInput', () => {
  test('adds a name the dictionary has as a matched skill, aliases included', async () => {
    render(<Harness />)

    await userEvent.type(input(), 'react{Enter}')
    await userEvent.type(input(), 'Node.js{Enter}')
    await userEvent.type(input(), 'golang{Enter}')

    const skills = screen.getByRole('list', { name: 'Your skills' })
    expect(skills).toHaveTextContent('React')
    expect(skills).toHaveTextContent('Node.js')
    expect(skills).toHaveTextContent('Go')
    expect(screen.queryByRole('list', { name: 'Your other skills' })).not.toBeInTheDocument()
  })

  test('adds a name it lacks as another skill, without an error', async () => {
    render(<Harness skills={['react']} />)

    await userEvent.type(input(), 'Figma')
    expect(screen.getByRole('button', { name: 'Add “Figma” as another skill' })).toBeInTheDocument()
    await userEvent.keyboard('{Enter}')

    expect(screen.getByRole('list', { name: 'Your other skills' })).toHaveTextContent('Figma')
    expect(screen.getByText(/used by the assistant. Not used to match jobs yet/)).toBeInTheDocument()
    expect(screen.queryByText(/isn't in the list/)).not.toBeInTheDocument()
    expect(input()).toHaveValue('')
  })

  test('adds it from the offer, once whatever the case', async () => {
    render(<Harness otherSkills={['Figma']} />)

    await userEvent.type(input(), 'Salesforce')
    await userEvent.click(screen.getByRole('button', { name: 'Add “Salesforce” as another skill' }))
    await userEvent.type(input(), 'figma{Enter}')

    const others = screen.getByRole('list', { name: 'Your other skills' })
    expect(others.querySelectorAll('li')).toHaveLength(2)
    expect(others).toHaveTextContent('Salesforce')
  })

  test('does not offer a name that starts like a technology', async () => {
    render(<Harness />)

    await userEvent.type(input(), 'Jav')

    expect(screen.queryByRole('button', { name: /as another skill/ })).not.toBeInTheDocument()
  })

  test('explains why a name can not be another skill', async () => {
    render(<Harness />)

    await userEvent.type(input(), 'Figma <b>{Enter}')

    expect(screen.getByText('Use letters, digits, spaces and + # . / - only')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Your other skills' })).not.toBeInTheDocument()
  })

  test('removes another skill from its chip', async () => {
    render(<Harness otherSkills={['Figma', 'Unity']} />)

    await userEvent.click(screen.getByRole('button', { name: 'Remove Figma' }))

    expect(screen.getByRole('list', { name: 'Your other skills' })).not.toHaveTextContent('Figma')
  })

  test('counts both lists against the limit of 20', () => {
    render(<Harness skills={['react']} otherSkills={Array.from({ length: 19 }, (_, index) => `Tool ${index}`)} />)

    expect(input()).toBeDisabled()
  })
})
