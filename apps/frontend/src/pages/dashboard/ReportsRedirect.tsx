/**
 * `/workspaces/:wid/reports` — redirects to the active variant's
 * dashboard, or renders a "select a variant from the header" prompt
 * when no variant is selected.
 *
 * The sidebar's "Reports" entry points here so the user can land on
 * something useful without first picking a variant from a route param.
 */
import { Navigate } from 'react-router-dom'
import { Card, CardContent } from '@/components/ui'
import { BarChart3 } from 'lucide-react'
import { useAppContext } from '@/hooks/useAppContext'
import { useWorkspacePath } from '@/hooks/useWorkspacePath'

export default function ReportsRedirect() {
  const { selectedVariantId } = useAppContext()
  const wp = useWorkspacePath()

  if (selectedVariantId) {
    return <Navigate to={wp(`/variants/${selectedVariantId}/dashboard`)} replace />
  }

  return (
    <div className="max-w-xl mx-auto py-12">
      <Card>
        <CardContent className="p-8 text-center">
          <BarChart3 className="h-10 w-10 text-muted-foreground mx-auto mb-3" />
          <h2 className="text-lg font-semibold">Reports</h2>
          <p className="text-sm text-muted-foreground mt-2">
            Please select an app and variant from the header to view its
            regression dashboard.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}
