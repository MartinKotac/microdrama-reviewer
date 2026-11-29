import { UploadForm } from "@/frontend/upload/upload-form";
import { LIMITS } from "@/service/config";
import { hasCredit } from "@/service/credit-service";

export const dynamic = "force-dynamic";

export default async function Home() {
  const credit = await hasCredit();
  return (
    <UploadForm
      outOfCredit={!credit}
      maxMb={LIMITS.maxUploadBytes / 1024 / 1024}
      maxSeconds={LIMITS.maxDurationSeconds}
    />
  );
}
