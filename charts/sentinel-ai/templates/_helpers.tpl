{{- define "sentinel-ai.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "sentinel-ai.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name (include "sentinel-ai.name" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}

{{- define "sentinel-ai.labels" -}}
app.kubernetes.io/name: {{ include "sentinel-ai.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end }}

{{- define "sentinel-ai.postgresSecretName" -}}
{{- default (printf "%s-postgres" (include "sentinel-ai.fullname" .)) .Values.postgres.existingSecret -}}
{{- end }}

{{- define "sentinel-ai.runtimeSecretName" -}}
{{- default (printf "%s-runtime" (include "sentinel-ai.fullname" .)) .Values.analyzer.llm.existingSecret -}}
{{- end }}

{{- define "sentinel-ai.externalDbSecretName" -}}
{{- default (printf "%s-runtime" (include "sentinel-ai.fullname" .)) .Values.externalDatabase.existingSecret -}}
{{- end }}

{{- define "sentinel-ai.externalRedisSecretName" -}}
{{- default (printf "%s-runtime" (include "sentinel-ai.fullname" .)) .Values.externalRedis.existingSecret -}}
{{- end }}

{{- define "sentinel-ai.renderSecretName" -}}
{{- default (printf "%s-runtime" (include "sentinel-ai.fullname" .)) .Values.integrations.render.existingSecret -}}
{{- end }}
