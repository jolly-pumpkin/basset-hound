// Error types that map onto CLI exit codes:
// 0 success, 1 user error, 2 config invalid, 3 paused or killed, 4 job failed.
export class BassetError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

export class UserError extends BassetError {
  constructor(message: string) { super(message, 1); }
}

export class ConfigError extends BassetError {
  readonly issues: string[];
  constructor(message: string, issues: string[] = []) {
    super(issues.length ? `${message}\n${issues.map((i) => `  - ${i}`).join('\n')}` : message, 2);
    this.issues = issues;
  }
}

export class PausedError extends BassetError {
  constructor(message: string) { super(message, 3); }
}

export class JobFailedError extends BassetError {
  constructor(message: string) { super(message, 4); }
}

export class TransitionError extends UserError {}
