import type { PushReport } from "@/lib/push-batching";
import { Button } from "@/components/ui/button";
import { Card, CardDescription } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const MAX_FAILURE_ROWS = 200;

export function StatTile({ label, value }: { label: string; value: number }) {
  return (
    <Card style="outline" padding="md" className="gap-1">
      <CardDescription className="uppercase tracking-wider">{label}</CardDescription>
      <p className="text-2xl font-semibold">{value}</p>
    </Card>
  );
}

export type ReportLabels = {
  title: string;
  succeeded: string;
  allSucceeded: string;
};

export const INGESTION_REPORT_LABELS: ReportLabels = {
  title: "Ingestion report",
  succeeded: "Succeeded",
  allSucceeded: "All records were ingested successfully.",
};

export function OperationReportPanel({
  report,
  onDownload,
  labels = INGESTION_REPORT_LABELS,
}: {
  report: PushReport;
  onDownload: () => void;
  labels?: ReportLabels;
}) {
  const visibleFailures = report.failures.slice(0, MAX_FAILURE_ROWS);

  return (
    <section className="space-y-3">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <h3 className="text-md font-semibold">{labels.title}</h3>
        <span className="text-sm text-subtle-text">
          {report.batches} batch(es) · {(report.durationMs / 1000).toFixed(1)}s · finished {new Date(report.finishedAt).toLocaleString()}
        </span>
      </div>

      <div className="grid gap-4 md:grid-cols-4">
        <StatTile label="Total records" value={report.total} />
        <StatTile label={labels.succeeded} value={report.succeeded} />
        <StatTile label="Failed" value={report.failed} />
        <StatTile label="Batches with failures" value={report.failedBatches} />
      </div>

      {report.failures.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold">Failed records ({report.failures.length})</h4>
            <Button variant="outline" colorScheme="primary" onClick={onDownload}>
              Download failures (CSV)
            </Button>
          </div>
          <Table size="sm" containerClassName="max-h-[480px] overflow-auto border border-border-color">
            <TableHeader>
              <TableRow>
                <TableHead>Record #</TableHead>
                <TableHead>ID</TableHead>
                <TableHead>Locale</TableHead>
                <TableHead>Batch</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Error</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleFailures.map((failure) => (
                <TableRow key={`${failure.recordIndex}-${failure.id}-${failure.locale}`}>
                  <TableCell>{failure.recordIndex + 1}</TableCell>
                  <TableCell className="font-mono">{failure.id || "-"}</TableCell>
                  <TableCell className="font-mono">{failure.locale || "-"}</TableCell>
                  <TableCell>{failure.batch}</TableCell>
                  <TableCell>{failure.statusCode || "network"}</TableCell>
                  <TableCell className="whitespace-normal break-all">{failure.errorMessage ?? "Unknown error"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {report.failures.length > MAX_FAILURE_ROWS ? (
            <p className="text-sm text-subtle-text">
              Showing the first {MAX_FAILURE_ROWS} of {report.failures.length} failures. Download the CSV for the full list.
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-subtle-text">{labels.allSucceeded}</p>
      )}
    </section>
  );
}
