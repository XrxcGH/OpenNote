// The chemistry and property windows in a real browser: each follows the theme with no axe violations, answers in
// words, and keeps its picture or table readable to a screen reader.
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectNoAxeViolations, renderUi } from '../../../test';
import { ChemCalcTool } from './ChemCalcTool';
import { PropertiesTool } from './PropertiesTool';
import { StructureTool } from './StructureTool';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('the chemistry calculators', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`have no axe violations in the ${theme} theme`, async () => {
      const { container } = renderUi(<ChemCalcTool />, { theme });
      await expectNoAxeViolations(container);
    });
  }

  it('show every tab in a narrow window without cutting any (T4-E06-3)', () => {
    const { container } = renderUi(
      <div style={{ inlineSize: '16rem', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' }} data-narrow>
        <ChemCalcTool />
      </div>,
    );
    const strip = screen.getByRole('tablist');
    const edge = container.querySelector('[data-narrow]')!.getBoundingClientRect().right;
    expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
    for (const tab of within(strip).getAllByRole('tab')) {
      expect(tab.getBoundingClientRect().right).toBeLessThanOrEqual(edge + 1);
    }
    expect(container.ownerDocument.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it('balance an equation and say the answer in a status region', () => {
    renderUi(<ChemCalcTool />);
    const status = document.querySelector('[data-chem-answer]')!;
    expect(status.textContent).toContain('C3H8 + 5O2 → 3CO2 + 4H2O');
    const box = screen.getByLabelText('Equation');
    fireEvent.change(box, { target: { value: 'H2 + O2' } });
    expect(status.textContent).toContain('arrow');
  });

  it('solve the ideal gas law for the empty box', async () => {
    renderUi(<ChemCalcTool />);
    await userEvent.click(screen.getByRole('tab', { name: 'Gas laws' }));
    const status = document.querySelector('[data-chem-answer]')!;
    expect(status.textContent).toContain('Volume = 22.41 L');
  });

  it('show the titration curve as a labeled picture', async () => {
    renderUi(<ChemCalcTool />);
    await userEvent.click(screen.getByRole('tab', { name: 'Titration' }));
    expect(screen.getByRole('img', { name: /Titration curve: pH starts at 2\.9/ })).toBeTruthy();
    expect(document.querySelector('[data-chem-answer]')!.textContent).toContain('Equivalence at 25 mL, pH 8.72');
  });
});

describe('the structure window', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`has no axe violations in the ${theme} theme`, async () => {
      const { container } = renderUi(<StructureTool />, { theme });
      await expectNoAxeViolations(container);
    });
  }

  it('draws a structure with a name, a formula, and an error in words', () => {
    renderUi(<StructureTool />);
    expect(screen.getByRole('img', { name: /Skeletal formula/ })).toBeTruthy();
    expect(screen.getByText(/C₉H₈O₄ · 180\.16 g\/mol/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Structure as SMILES text'), { target: { value: 'C(C' } });
    expect(screen.getByText('A bracket ( ) does not match.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Put on page as ink' }).hasAttribute('disabled')).toBe(true);
  });
});

describe('the property tables', () => {
  for (const theme of ['light', 'dark'] as const) {
    it(`have no axe violations in the ${theme} theme`, async () => {
      const { container } = renderUi(<PropertiesTool />, { theme });
      await expectNoAxeViolations(container);
    });
  }

  it('head the ideal-gas columns with their own units, and k as the ratio cp/cv', async () => {
    renderUi(<PropertiesTool />);
    await userEvent.click(screen.getByRole('tab', { name: 'Ideal gases' }));
    const table = screen.getByRole('region', { name: 'Ideal-gas properties' });
    const heads = within(table)
      .getAllByRole('columnheader')
      .map((head) => head.textContent);
    // Air at 300 K: cp 1.005 kJ/(kg K), R 0.287 kJ/(kg K), k = cp/cv = 1.4 (it was headed "k (W/m·K)").
    expect(heads).toContain('cp (kJ/kg·K)');
    expect(heads).toContain('k = cp/cv');
    expect(heads.some((head) => (head ?? '').includes('W/m'))).toBe(false);
  });

  it('read steam at a temperature and search materials', async () => {
    renderUi(<PropertiesTool />);
    expect(screen.getByRole('region', { name: 'Saturated steam table' })).toBeTruthy();
    expect(screen.getByText(/100 °C · 101\.42 kPa/)).toBeTruthy();
    await userEvent.click(screen.getByRole('tab', { name: 'Materials' }));
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: '6061' } });
    const table = screen.getByRole('region', { name: 'Materials table' });
    expect(within(table).getByText(/Aluminum 6061/)).toBeTruthy();
    expect(within(table).getAllByRole('row').length).toBe(2);
  });
});
