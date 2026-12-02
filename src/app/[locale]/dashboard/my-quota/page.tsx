import { AlertCircle } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { getMyQuota } from "@/actions/my-usage";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { getSession } from "@/lib/auth";
import { getSystemSettings } from "@/repository/system-config";
import { QuotaCards } from "../../my-usage/_components/quota-cards";
import { TopupCard } from "../../my-usage/_components/topup-card";

export const dynamic = "force-dynamic";

export default async function MyQuotaPage({ params }: { params: Promise<{ locale: string }> }) {
  // Await params to ensure locale is available in the async context
  const { locale } = await params;

  const [quotaResult, session, systemSettings, tNav, tCommon] = await Promise.all([
    getMyQuota(),
    getSession(),
    getSystemSettings(),
    getTranslations({ locale, namespace: "dashboard.nav" }),
    getTranslations({ locale, namespace: "common" }),
  ]);

  // Handle error state
  if (!quotaResult.ok) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-medium">{tNav("myQuota")}</h3>
        </div>
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertTitle>{tCommon("error")}</AlertTitle>
          <AlertDescription>{quotaResult.error}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const quota = quotaResult.data;
  const quotaCards = <QuotaCards quota={quota} currencyCode={systemSettings.currencyDisplay} />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-medium">{tNav("myQuota")}</h3>
      </div>

      {session && session.user.id > 0 ? (
        <TopupCard quota={quota}>{quotaCards}</TopupCard>
      ) : (
        quotaCards
      )}
    </div>
  );
}
