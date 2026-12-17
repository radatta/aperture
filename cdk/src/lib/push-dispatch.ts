import { fileURLToPath } from 'node:url';
import { Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import { Construct } from 'constructs';
import { reservedConcurrency } from '../config/devAccount';

const DISPATCH_ENTRY = fileURLToPath(
  new URL('../../../lambdas/src/pushDispatch.ts', import.meta.url),
);

// 20 s, under the schedule's 60 s rate, so two ticks never overlap, whatever concurrency is reserved. The
// handler starts no send in its last 12 s (TICK_SAFETY_MS, lambdas/src/pushDispatch.ts), and each send is capped
// at 10 s (livePush.ts).
export const PUSH_DISPATCH_TIMEOUT = Duration.seconds(20);

export interface PushDispatchProps {
  stage: string;
  table: dynamodb.Table;
  appUrl: string; // the stage's app origin: every tap-through link, and the VAPID `sub` (D13)
  vapidPrivateKeyArn: string; // arn:…:parameter/aperture/<stage>/push/vapid_private_key — nothing wider
  googleSsmArn: string; // arn:…:parameter/aperture/<stage>/google — the habit nudges' calendar hold reads under it
}

// The reminder poller (lambdas/src/pushDispatch.ts, reminders.md): every minute, EventBridge Scheduler
// invokes it to send what's due as Web Push, then to make each repeating task due at its user's day start
// (seriesTick.ts, recurring.md D10). No Function URL — it never serves HTTP — and no user id in
// its input: it ticks over the push registry. The only holder of the VAPID private key. Cost bound
// (INFRA §11, reminders.md §5): steady ≈ 43,200 × ~0.3 s × 0.25 GB a month (free tier; ≈ $0.04/mo, mostly
// DynamoDB); a tick stuck at its timeout every minute ≈ 7,200 GB-s ≈ $0.12/day of compute (≈ $0.15/day with
// DynamoDB and logs), sends capped by the per-user daily guard.
export class PushDispatch extends Construct {
  readonly fn: NodejsFunction;

  constructor(scope: Construct, id: string, props: PushDispatchProps) {
    super(scope, id);
    const { stage, table, appUrl, vapidPrivateKeyArn, googleSsmArn } = props;
    const { account, region } = Stack.of(this);

    // Created here (not left to Lambda) so it gets a retention; safe because the group is new.
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/lambda/aperture-push-dispatch-${stage}`,
      retention: stage === 'prod' ? logs.RetentionDays.ONE_MONTH : logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Its own role, without AWSLambdaBasicExecutionRole: that policy's logs:CreateLogGroup let a tick still
    // running as a deploy deleted the function and its group re-create the group outside the stack, and the
    // orphan then failed every later deploy by name (dev, 2026-11-08). The stack owns the group; the function
    // only writes to it.
    const fnRole = new iam.Role(this, 'FnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    logGroup.grantWrite(fnRole);
    this.fn = new NodejsFunction(this, 'Fn', {
      functionName: `aperture-push-dispatch-${stage}`,
      role: fnRole,
      entry: DISPATCH_ENTRY,
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: PUSH_DISPATCH_TIMEOUT,
      memorySize: 256,
      logGroup,
      // One tick at a time, whatever happens: 1 on prod and on dev (config/devAccount.ts).
      ...reservedConcurrency(stage, `aperture-push-dispatch-${stage}`),
      environment: { TABLE_NAME: table.tableName, STAGE: stage, APP_URL: appUrl },
      bundling: { format: OutputFormat.ESM, minify: true, externalModules: ['@aws-sdk/*'] },
    });
    // Never retried by Lambda: fail-closed by design (D3) — a reminder's dedup row is written before its
    // send, so a retry would only re-spend a tick; a missed tick is caught up by the next one's window.
    this.fn.configureAsyncInvoke({ retryAttempts: 0, maxEventAge: Duration.minutes(1) });

    // Exactly what a tick does: point reads (consistent), conditional puts, begins_with + GSI1 queries, and
    // deletes (a gone device, swept dedup rows, a sent test). The series pass reads and puts the user's tasks,
    // plans and series with the same four. No UpdateItem / BatchWrite. GSI1 is named.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:DeleteItem'],
        resources: [table.tableArn, `${table.tableArn}/index/GSI1`],
      }),
    );
    // The private key, read only (the operator writes it). SecureString under the default aws/ssm key
    // needs no KMS statement.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [vapidPrivateKeyArn] }),
    );
    // The habit nudges' calendar hold (reminders.md → §2b) reads busy time as the BFF does: the Google
    // client creds and each account's refresh token, read only — the client writes SSM only at connect and
    // remove, which stay the BFF's. The series pass makes a timed occurrence's calendar event with the same
    // reads (an insert is an HTTPS call, no AWS grant). So this role can read every connected account's refresh token (INFRA).
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          `${googleSsmArn}/client_id`,
          `${googleSsmArn}/client_secret`,
          `${googleSsmArn}/tokens/*`,
        ],
      }),
    );
    // cdk-nag matches acks by id across the app, so this repeats the BFF's; kept so the function states its
    // own wildcard. The statement, not the ack, does the scoping (the workaround: app-stack.ts ackLambdaIam).
    this.fn.node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
      [`AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:ssm:${region}:<AWS::AccountId>:parameter/aperture/${stage}/google/tokens/*]`]:
        'Per-account refresh tokens live at .../google/tokens/<sub>/refresh_token; the dynamic <sub> needs the trailing wildcard. Read only.',
    });

    // Every minute, never retried. L1 with its own role so the invoke grant is the exact function ARN, in
    // its own one-schedule group: Scheduler checks the trust policy's SourceArn against the group's ARN,
    // so only this schedule may assume the role (confused-deputy guard, as finance-sync.ts).
    const group = new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', {
      name: `aperture-push-${stage}`,
    });
    const role = new iam.Role(this, 'ScheduleRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: {
          StringEquals: {
            'aws:SourceAccount': account,
            'aws:SourceArn': group.attrArn,
          },
        },
      }),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [this.fn.functionArn],
      }),
    );
    new scheduler.CfnSchedule(this, 'Schedule', {
      name: `aperture-push-dispatch-${stage}`,
      groupName: group.ref,
      // Once a minute. Scheduler fires neither rate nor cron at :00 — its precision is 60 s, and dev's ticks
      // started at :37 under both (measured 2026-11-08) — so a reminder goes out within its minute, up to ~60 s
      // after it (reminders.md → §3).
      scheduleExpression: 'cron(* * * * ? *)',
      flexibleTimeWindow: { mode: 'OFF' },
      target: {
        arn: this.fn.functionArn,
        roleArn: role.roleArn,
        input: JSON.stringify({ mode: 'tick' }),
        retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 },
      },
    });
  }
}
