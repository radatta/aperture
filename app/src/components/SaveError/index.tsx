import { Button } from '../Button';
import { Text } from '../Text';

// The line under a field whose text isn't stored (useFieldSave), as an alert. Try again is there for the keyboards
// with no Enter (an iPhone's number pad).
export function SaveError({
  id,
  error,
  onRetry,
  className,
}: {
  id?: string;
  error: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div role="alert" className={className}>
      <div className="flex flex-wrap items-center gap-2">
        <Text id={id} size="xs" tone="danger">
          {error}
        </Text>
        {onRetry && (
          // Focus stays in the field: taking it would blur the field, a second save of the same text.
          <Button
            variant="ghost"
            size="sm"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRetry}
          >
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
