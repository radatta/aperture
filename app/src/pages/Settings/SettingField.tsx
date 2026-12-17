import { useId } from 'react';
import type { Settings, SettingsPatch } from '@aperture/shared';
import { Field } from '../../components/Field';
import type { FieldProps } from '../../components/Field';
import { SaveError } from '../../components/SaveError';
import { useApi } from '../../data/api-context';
import { qk } from '../../data/queryKeys';
import { useReread } from '../../data/hooks/useReread';
import { useUpdateSettings } from '../../data/hooks/useSettings';
import { useFieldSave } from '../../lib/useFieldSave';
import { SectionFlag } from './SettingsSection';

export type ParseNumber = (text: string) => { value: number; text: string } | { error: string };

// One typed setting: saved on leaving it or Enter, with its own error line and the section's flag.
export function SettingField({
  settings,
  show,
  parse,
  patch,
  ...field
}: {
  settings: Settings;
  show: (s: Settings) => string;
  parse: ParseNumber;
  patch: (value: number) => SettingsPatch;
} & Omit<FieldProps, 'value' | 'onChange' | 'onBlur' | 'onKeyDown'>) {
  const api = useApi();
  const update = useUpdateSettings();
  const reread = useReread();
  const errorId = useId();
  const f = useFieldSave<number>({
    id: `setting:${field.label}`,
    stored: show(settings),
    parse,
    save: (value) => update.mutateAsync(patch(value)),
    reread: async () => show(await reread<Settings>(qk.settings(), () => api.getSettings())),
  });
  return (
    <div className="flex max-w-60 flex-col gap-1">
      <Field
        {...field}
        value={f.text}
        onChange={(e) => f.onChange(e.target.value)}
        onBlur={f.onBlur}
        onKeyDown={(e) => e.key === 'Enter' && f.saveNow()}
        aria-invalid={f.error !== null}
        aria-describedby={f.error ? errorId : undefined}
      />
      {f.error && (
        <>
          <SectionFlag tone="danger" label="Not saved" />
          <SaveError id={errorId} error={f.error} onRetry={f.canRetry ? f.saveNow : undefined} />
        </>
      )}
    </div>
  );
}
