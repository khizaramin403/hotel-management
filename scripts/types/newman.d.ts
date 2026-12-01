declare module "newman" {
  namespace newman {
    export interface NewmanRunOptions {
      collection: Record<string, unknown>;
      environment?: Record<string, unknown>;
      envVar?: Array<{ key: string; value: string }>;
      folder?: string | string[];
      reporters?: string | string[];
      reporter?: Record<string, Record<string, unknown>>;
    }

    export interface NewmanRunSummary {
      run?: {
        failures?: Array<unknown>;
      };
    }

    export function run(
      options: NewmanRunOptions,
      callback: (err: Error | null, summary?: NewmanRunSummary) => void,
    ): void;
  }

  export = newman;
}
