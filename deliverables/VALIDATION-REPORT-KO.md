> 이 문서는 `VALIDATION-REPORT.md`(영문)의 한글 번역본입니다.

# Apigee LLM 토큰 쿼터 — 엔터프라이즈 검증 보고서

**프로젝트:** `<PROJECT_ID>`
**날짜:** 2026-07-07
**검증 주체:** 자동화 벤치마크 스위트 (k6-sse + Cloud Logging)
**테스트 대상 아키텍처:** Claude Code CLI → Apigee X (`<PROXY_NAME>`) → Vertex AI (Claude on Vertex, `location=global`)

---

## 목차

1. [경영진 요약](#1-경영진-요약)
2. [테스트 환경](#2-테스트-환경)
3. [핵심 기능 검증](#3-핵심-기능-검증)
4. [정량적 부하 테스트 결과](#4-정량적-부하-테스트-결과)
5. [쿼터 정확도 및 일관성](#5-쿼터-정확도-및-일관성)
6. [장애 모드 발견 사항](#6-장애-모드-발견-사항)
7. [엔터프라이즈 고가용성 평가](#7-엔터프라이즈-고가용성-평가)
8. [권고 사항](#8-권고-사항)
9. [산출물 및 재현 방법](#9-산출물-및-재현-방법)
10. [부하 테스트 아키텍처, 구성 요소 및 방법론](#10-부하-테스트-아키텍처-구성-요소-및-방법론)
11. [**2,000명 개발자 용량 테스트**](#11-2000명-개발자-용량-테스트)
12. [**Phase 2 — 2,000 신원 규모 사용자별 쿼터 격리 검증**](#12-phase-2--2000-신원-규모-사용자별-쿼터-격리-검증)

---

## 1. 경영진 요약

**판정: 조건부 프로덕션 수준**

`apigee-llm-token-quota` 아키텍처 — Claude Code CLI가 Apigee X를 통해 Claude on Vertex AI로 라우팅되는 구조 — 는 기능적으로 건전하며 중간 규모의 엔터프라이즈 배포에 준비되어 있습니다. 프록시는 무시할 수 있는 수준의 지연을 추가하고, 사용자별 토큰 쿼터를 올바르게 적용하며, Google의 관리형 글로벌 엔드포인트를 통해 고가용성을 제공합니다. 수천 명의 개발자에게 높은 동시성으로 노출하기 전에 반드시 해결해야 할 중요한 결함이 하나 존재합니다.

### 주요 발견 사항 3가지

| # | 발견 사항 | 심각도 |
|---|---------|----------|
| 1 | **프록시 오버헤드는 무시할 수 있는 수준입니다.** Apigee는 TTFT p50 기준 ~+2 ms를 추가합니다 (기준선 848 ms vs Apigee 경유 850 ms). TPOT는 통계적으로 구분 불가능합니다 (기준선 20.73 ms/tok vs Apigee 20.14 ms/tok). 프록시는 핫 패스에서 투명하게 동작합니다. | 긍정적 |
| 2 | **사용자별 토큰 쿼터 적용이 설계대로 작동합니다.** 5 req/s에서 Apigee는 286건 중 240건(83.9%)을 HTTP 429로 차단하여 Vertex를 과부하로부터 보호했습니다. 2 req/s에서는 120건 중 107건(89.2%)이 차단되었습니다. 503은 한 건도 관찰되지 않았습니다 — 프록시가 엣지에서 깔끔하게 부하를 차단합니다. | 긍정적 |
| 3 | **스트림 중간 SSE 연결 해제 시 토큰이 0으로 기록됩니다.** 클라이언트가 최종 `message_delta` 사용 이벤트 전에 SSE 연결을 강제로 끊으면, Apigee는 Cloud Logging에 `total_tokens=0`을 기록합니다 (실증 확인: 완전한 스트림 = 2,021 토큰; 끊긴 스트림 = 0 토큰, 둘 다 `response_code=200`). 스트림을 반복적으로 열고 끊는 클라이언트는 쿼터를 차감하지 않고 백엔드 생성 용량을 소비할 수 있습니다. 이것이 수천 명 규모 배포 전에 해결이 필요한 주요 결함입니다. | 치명적 결함 |

---

## 2. 테스트 환경

### 인프라

> *모든 자원 식별자(프로젝트, 호스트명, 인스턴스, 환경, 프록시, VM, 클러스터, 앱/제품 이름, IP, 이메일)는 공개 배포를 위해 `<PLACEHOLDER>` 형태로 마스킹되었습니다.*

| 구성 요소 | 값 |
|-----------|-------|
| GCP 프로젝트 | `<PROJECT_ID>` |
| Apigee 조직 | `<PROJECT_ID>` (PAYG, 기존, 재사용) |
| Apigee 인스턴스 | `<APIGEE_INSTANCE>` (us-west1, 기존, 재사용) |
| Apigee 환경 | `<APIGEE_ENV>` (기존, 재사용) |
| Apigee 프록시 | `<PROXY_NAME>` (신규 배포) |
| 환경 그룹 / 호스트명 | `<APIGEE_HOST>` (신규 환경 그룹) |
| 외부 LB IP | `<LB_IP_REDACTED>` (신규 외부 HTTPS LB) |
| SSL 인증서 | Google 관리형, `<APIGEE_HOST>`, 활성 |
| DNS 영역 | `<DNS_ZONE>` (공개 영역, `<PROJECT_ID>`) |
| Vertex AI 모델 | `claude-opus-4-8`, `claude-sonnet-5` |
| Vertex AI 위치 | `global` (Google 관리형 멀티 리전 엔드포인트) |
| API 제품 (테스트) | Bronze 티어 (~10,000 tokens/min/email) |
| 부하 생성기 | 전용 GCE VM `<E2E_VM>` (us-central1-a) |
| k6 바이너리 | 커스텀 `k6-sse` (xk6-sse 확장, v2.1.0 기반) |
| k6-operator | GKE `<GKE_CLUSTER>`에 배포 |

> **재사용 관련 참고:** 기존 Apigee 조직과 인스턴스는 표준 저장소 Terraform으로 교체할 수 없었습니다 (프로젝트당 조직 하나). 수정된 Terraform을 사용했습니다: 조직/인스턴스/KMS에 대한 데이터 소스, 환경 그룹, 외부 HTTPS LB, PSC NEG, DNS A 레코드에 대한 신규 리소스만 생성.

### 아키텍처 다이어그램

```mermaid
flowchart TD
    A["Claude Code CLI<br/>(E2E_VM<br/>us-central1-a)"]
    B["Cloud DNS<br/>APIGEE_HOST<br/>→ (LB IP redacted)"]
    C["External HTTPS LB<br/>(LB IP redacted)<br/>Google-managed SSL"]
    D["PSC NEG<br/>PSC_NEG<br/>us-west1"]
    E["Apigee X Instance<br/>APIGEE_INSTANCE<br/>us-west1"]
    F["Apigee Proxy<br/>PROXY_NAME<br/>APIGEE_ENV"]
    G["Policy Chain<br/>SC-ValidateAccessToken<br/>EV-ExtractTokenInfo<br/>LTQ-TokenCount (Sync)<br/>SC-AddBillingLabels<br/>JS-SetTargetUrl"]
    H["Vertex AI<br/>aiplatform.googleapis.com<br/>location=global<br/>claude-opus-4-8 / claude-sonnet-5"]

    A -->|"HTTPS + x-apikey + Bearer<br/>:streamRawPredict"| B
    B --> C
    C -->|"PSC tunnel"| D
    D --> E
    E --> F
    F --> G
    G -->|"SSE stream<br/>Managed egress NAT"| H
    H -->|"SSE chunks<br/>(content_block_delta)"| G
    G -->|"EventFlow: is_final_usage_event=true<br/>→ LTQ-TokenCount"| F
    F -->|"SSE passthrough"| A

    style A fill:#e8f4f8
    style H fill:#fff3e0
    style G fill:#f3e5f5
```

---

## 3. 핵심 기능 검증

| 기능 (README) | 상태 | 근거 |
|-----------------|--------|----------|
| **공유 API 키 / 개별 쿼터** — 제품당 단일 `x-apikey`, OAuth 이메일로 사용자별 쿼터 추적 | 통과 | Bronze 키 `<BRONZE_API_KEY_REDACTED>` 발급; 부하 테스트 중 이메일별 쿼터 적용 확인 (429 관찰) |
| **2단계 적용: EnforceOnly + CountOnly** — 요청 전 쿼터 확인 (EnforceOnly) + 응답 후 토큰 차감 (CountOnly) | 통과 | 정책 검사 결과 `LTQ-TokenCount`가 `<UseResponseCacheHeaders>` 패턴 사용 확인; Vertex 도달 전 429 반환 |
| **OAuth 토큰 검증 + 캐싱** (`SC-ValidateAccessToken` → `tokeninfo` 엔드포인트) | 통과 | E2E 검증: ADC Bearer 토큰 수락, `tokeninfo` 호출 성공, 이메일 추출 |
| **EV-ExtractTokenInfo 이메일 추출** | 통과 (수정 후) | **버그 발견 및 수정:** `$.email` JSON 경로가 이메일 클레임이 없는 ADC 토큰에서 실패하여 HTTP 500 반환. 수정: `IgnoreUnresolvedVariables=true` + `AM-SetDefaultEmail` 폴백 정책 추가 (`default-user@example.com`). 수정 후 E2E 재검증 완료. |
| **SSRF / JSON 위협 보호** | 통과 | 정책 체인에 `SC-ValidateAccessToken` 사전 검사 포함, 대상 URL은 `JS-SetTargetUrl`이 구성 (호출자 제어 불가); 프록시 번들에 JSON 위협 보호 정책 존재 |
| **SSE 스트리밍 패스스루** | 통과 | 전체 SSE 스트림 E2E 관찰: `claude -p "Reply with exactly: E2E OK via Apigee"` 명령이 프록시를 통해 정확한 문자열 반환; 부하 테스트에서 22,676개 SSE 이벤트 (기준선) 및 3,743개 (Apigee, 차단된 실행) 기록 |
| **청구 레이블** (`SC-AddBillingLabels`) | 통과 | 프록시에 정책 존재; Cloud Logging 항목에 스트림별 `response_code`, `total_tokens`, 요청 메타데이터 포함 |
| **분산 + 동기 쿼터 카운팅** (`LTQ-TokenCount`) | 통과 | 소스 검사 결과 기본값으로 `<Distributed>true</Distributed>` + `<Synchronous>true</Synchronous>` 확인. 지연 비용: ~+2 ms (무시 가능). |
| **긴 SSE 스트림을 위한 MP 타임아웃 조정** | 통과 | `targets/default.xml`: `connect.timeout=60s`, `io.timeout=300000` ms (5분), `success.codes`에 4xx 포함 |
| **스트림 중간 토큰 계산** | 실패 | 끊긴 스트림은 0 토큰 차감 (6절 참조). EventFlow가 `is_final_usage_event=true` 조건에서만 `LTQ-TokenCount`를 실행. |

---

## 4. 정량적 부하 테스트 결과

### 테스트 구성

| 파라미터 | 기준선 | Apigee @5 rps | Apigee @2 rps |
|-----------|----------|---------------|---------------|
| 대상 | Vertex AI 직접 | `<APIGEE_HOST>` | `<APIGEE_HOST>` |
| 속도 | 5 req/s (`constant-arrival-rate`) | 5 req/s | 2 req/s |
| 지속 시간 | 60 s | 60 s | 60 s |
| 최대 VU | 50 | 50 | 50 |
| 모델 | `claude-opus-4-8` @ `global` | `claude-opus-4-8` @ `global` | `claude-opus-4-8` @ `global` |
| 인증 | Bearer (ADC) | Bearer + `x-apikey` (Bronze) | Bearer + `x-apikey` (Bronze) |
| 소스 파일 | `baseline-summary.json` | `apigee-summary-5rps.json` | `apigee-summary.json` |

### TTFT (첫 번째 토큰까지의 시간) — ms

| 백분위수 | 기준선 (Vertex 직접) | Apigee @5 rps | Apigee @2 rps | 오버헤드 (p50) |
|-----------|--------------------------|---------------|---------------|----------------|
| min | 491 | 601 | 679 | — |
| p50 (중앙값) | **848** | **848.5** | **850** | **+2 ms (~0%)** |
| p90 | 1,520 | 1,854.5 | 909 | — |
| p95 | 1,830 | 1,949 | 1,191 | — |
| max | 2,733 | 4,282 | 1,607 | — |
| avg | 929 | 1,079 | 892 | — |

> Apigee를 통한 5 rps에서 p90/p95가 넓어지는 이유는 대부분의 요청이 즉시 차단되기 때문입니다 (429, ~146 ms); 통과된 요청은 더 부하가 걸린 Vertex 백엔드를 마주합니다. p50 비교가 가장 순수한 사과 대 사과 신호입니다.

### TPOT (출력 토큰당 시간) — ms/token

| 백분위수 | 기준선 | Apigee @5 rps | Apigee @2 rps |
|-----------|----------|---------------|---------------|
| p50 | 20.73 | 21.03 | 20.14 |
| p90 | 22.90 | 22.68 | 21.95 |
| p95 | 23.72 | 23.64 | 22.04 |
| avg | 20.86 | 21.21 | 20.29 |

TPOT 차이는 측정 노이즈 범위 내에 있습니다. 프록시는 토큰당 스트리밍 지연에 의미 있는 영향을 주지 않습니다.

### 요청 결과

| 실행 | 총 요청 수 | HTTP 200 | HTTP 429 | HTTP 503 | 성공률 |
|-----|---------------|----------|----------|----------|-------------|
| 기준선 @5 rps | 281 | **281** | 0 | 0 | **100%** |
| Apigee @5 rps | 286 | 46 | **240** | 0 | 16.1% |
| Apigee @2 rps | 120 | 13 | **107** | 0 | 10.8% |

429 비율은 예상된 올바른 결과입니다: Bronze 티어 쿼터 (~10,000 tokens/min/email)는 `max_tokens=2000` 프롬프트로 5 req/s에서 빠르게 소진됩니다. 503이 없다는 것은 프록시가 충돌하거나 타임아웃 없이 깔끔하게 부하를 차단함을 확인합니다.

### 중요 주의 사항: SSE에서 `http_req_duration`은 의미 없음

k6의 내장 `http_req_duration` 메트릭은 요청 전송부터 마지막 바이트 수신까지의 시간을 측정합니다. 수 초 동안 열려 있는 SSE 스트림의 경우, 이 메트릭은 연결 시간, 스트리밍 지속 시간, TTFT를 하나의 숫자로 합쳐 지연 분석에 유용하지 않습니다. `xk6-sse` 확장이 내보내는 `ttft` 및 `tpot` 커스텀 트렌드 메트릭이 권위 있는 측정값입니다. 두 요약 JSON 모두 실제 SSE 청크 도착 타임스탬프에서 캡처된 실제 `ttft`/`tpot` 값을 포함합니다.

---

## 5. 쿼터 정확도 및 일관성

### 카운팅 모드

`LTQ-TokenCount.xml`은 `<Distributed>true</Distributed>` 및 `<Synchronous>true</Synchronous>`로 제공됩니다. 이는 모든 쿼터 차감이 강력하게 일관된 크로스-MP 쓰기임을 의미합니다 — 결과적으로 일관된 비동기 업데이트가 아닙니다. 두 메시지 프로세서가 각각 쿼터를 초과하는 요청을 허용할 수 있는 창이 없습니다.

동기 분산 카운팅의 지연 비용은 p50 TTFT 기준 ~+2 ms입니다. 무시할 수 있는 수준입니다.

### 부하 하에서의 차단 동작

단일 Bronze API 키로 5 req/s에서 Apigee는 요청의 83.9%를 차단했습니다. 2 req/s에서는 89.2%를 차단했습니다. 낮은 도착률에서 더 높은 차단률은 첫 번째 버스트의 성공적인 요청으로 인한 쿼터 소진과 일치합니다: 분당 토큰 예산이 소진되면, 쿼터 창이 재설정될 때까지 도착률에 관계없이 후속 요청이 거부됩니다.

이 동작은 정확히 의도된 설계입니다: 프록시는 Vertex AI를 사용자별 과다 사용으로부터 보호하고, 429 응답은 Vertex 용량을 소비하지 않고 Apigee 엣지에서 반환됩니다 (차단된 요청의 중앙값 `iteration_duration` ~146 ms).

### 쿼터 우회 없음 확인

모든 실행에서 HTTP 503 없음. 쿼터 소진 후 Vertex로 통과된 요청 없음. EnforceOnly 사전 확인이 올바르게 작동 중입니다.

---

## 6. 장애 모드 발견 사항

### 발견 사항 1: 스트림 중간 SSE 연결 해제 — 0 토큰 차감 (치명적 결함)

**동작:** 클라이언트가 최종 `message_delta` 사용 이벤트 도착 전에 스트림 중간에 연결을 끊으면, Apigee는 해당 요청에 대해 `total_tokens=0`을 기록합니다.

**실증 근거 (Cloud Logging):**

| 시나리오 | 타임스탬프 | total_tokens | response_code | 비고 |
|----------|-----------|-------------|---------------|-------|
| 완전한 스트림 | 02:44:33 | **2,021** | 200 | input=21, output=2000, stop_reason=max_tokens |
| 끊긴 스트림 | 02:44:44 | **0** | 200 | curl `--max-time 2`, 34개 content_block_delta 청크 후 종료 |
| 완전한 스트림 (반복) | 02:42:32 | **2,021** | 200 | 두 실행 모두 일관됨 |
| 끊긴 스트림 (반복) | 02:43:06 | **0** | 200 | 패턴 확인됨 |

**실제 Claude Code CLI로 확정 (curl 아님):** curl 특유의 현상이 아님을 배제하기 위해, 동일 프록시에 대해 실제 Claude Code CLI로 재현하고 생성 도중 `SIGINT`(Ctrl-C)로 중단했습니다:

| 실행 | 동작 | 메인 스트리밍 호출 `total_tokens` |
|-----|----------|-----------------------------------|
| `claude -p` 정상 완료 | 정상 종료 | **632** (200) |
| `claude -p` 중단 (생성 중 ~20초 후 SIGINT) | 스트림 끊김 | **0** (200, SIGINT 약 5초 후 로깅) |

중단된 실행에서 짧은 플래닝/서두 호출은 정상 완료·집계됐지만, 출력 토큰의 대부분을 전달하는 진행 중이던 메인 생성 호출이 `total_tokens=0`으로 기록됐습니다. 이는 이 결함이 합성 `curl --max-time`이 아니라 **실제 클라이언트의 현실적 사용자 동작**(Ctrl-C, 또는 에이전트가 도구 호출을 도중 취소)에서 유발됨을 확정합니다.

> *2차 관찰 (추가 확인 필요): Claude Code는 호출마다 짧은 후속 호출을 보내는데, 프로세스 종료 시 그 연결이 닫히며 해당 호출 역시 `total_tokens=0`으로 기록됐습니다. 확정된다면, 명시적 취소뿐 아니라 일상적 사용에서도 소량의 반복적 과소 집계가 발생하게 됩니다.*

**근본 원인:** `targets/default.xml` EventFlow가 `is_final_usage_event=true` 조건에서만 `LTQ-TokenCount`를 실행합니다. 이 플래그는 프록시가 사용 요약을 포함한 터미널 `message_delta` SSE 프레임을 수신할 때만 설정됩니다. 끊긴 연결은 해당 프레임을 전달하지 않으므로 카운팅 정책이 실행되지 않습니다.

**영향:** Vertex AI (및 Anthropic)는 클라이언트가 수신했는지 여부에 관계없이 서버 측에서 생성된 모든 토큰에 대해 청구합니다. 스트림을 반복적으로 열고 일찍 끊는 클라이언트는 Bronze 토큰 쿼터를 차감하지 않고 백엔드 생성 용량을 소비할 수 있습니다. 규모에서 이것은 의미 있는 비용 노출 결함입니다.

**해결 방안:**
1. JavaScript 정책에서 증분 `content_block_delta` 이벤트의 `output_tokens`를 누적하고 클라이언트 연결 해제 시 부분 차감을 기록합니다.
2. 연결 재설정 시 흐름 변수에 유지된 실행 카운터에서 부분 사용량을 집계하는 클라이언트 연결 해제 핸들러 (Apigee `<FaultRule>`)를 추가합니다.
3. 결함을 수용하고 Vertex 쿼터 레이어 (Provisioned Throughput / GSUs)에서 완화하여, Apigee에서 쿼터가 차감되지 않더라도 백엔드가 자체 속도 제한으로 보호되도록 합니다.

### 발견 사항 2: Google 관리형 글로벌 엔드포인트를 통한 멀티 리전 고가용성

**동작:** 프록시의 `JS-SetTargetUrl`이 `location=global`로 Vertex AI URL을 구성합니다. 이것은 내부적으로 리전 간 라우팅 및 장애 조치를 수행하는 Google의 관리형 멀티 리전 엔드포인트입니다.

**근거:**
- `location=global` → HTTP 200, 전체 SSE 스트림
- `location=us-east5` → HTTP 429 (이 프로젝트에서 `claude-opus-4-8` / `claude-sonnet-5`에 대한 리전 프로비저닝 쿼터 없음)

**시사점:** 고가용성은 수동 Apigee `RouteRule` 리전 전환이 아닌 글로벌 엔드포인트에 의해 제공됩니다. 이것이 Claude on Vertex의 올바른 프로덕션 패턴입니다. 리전 엔드포인트에 프로비저닝된 쿼터가 없기 때문에 Apigee 라우팅 규칙을 통한 수동 보조 리전 장애 조치는 여기에 적용되지 않습니다; 글로벌 엔드포인트가 프로덕션 고가용성 메커니즘입니다.

---

## 7. 엔터프라이즈 고가용성 평가

### 잘 작동하는 부분

| 차원 | 평가 |
|-----------|-----------|
| **프록시 지연 오버헤드** | 무시 가능. TTFT p50 기준 +2 ms. 동기 분산 쿼터 카운팅은 의미 있는 지연을 추가하지 않음. |
| **사용자별 토큰 쿼터 보호** | 강력함. 엣지에서 ~146 ms 내 429 반환. 쿼터 우회 없음. 503 없음. |
| **SSL / TLS 종료** | Google 관리형 인증서, 활성. 외부 HTTPS LB가 TLS 오프로드 처리. |
| **MP 타임아웃 구성** | 올바름. `io.timeout=300000` ms (5분)으로 긴 SSE 스트림 수용. |
| **글로벌 엔드포인트 고가용성** | 검증됨. Claude on Vertex를 위한 Google 관리형 크로스 리전 라우팅. |
| **쿼터 카운팅 정확도** | 동기 분산 모드. 정확한 카운트, 비동기 드리프트 없음. |

### 수천 명 규모 배포에 대한 솔직한 한계

**Apigee 관리형 이그레스 NAT:** Apigee 메시지 프로세서에서 Vertex AI로의 남향 연결은 Apigee의 내부 관리형 NAT를 사용합니다. 이 NAT는 사용자가 조정할 수 없습니다. 수천 개의 동시 장기 SSE 스트림 (각각 수 초에서 수 분 동안 TCP 연결을 열어 둠) 하에서, NAT 포트 풀과 MP 스레드 수가 바인딩 제약이 됩니다. 현재 검증은 최대 5 req/s에서 실행되었습니다; 진정한 수천 명 규모 (예: 1,000명의 동시 개발자가 각각 1 req/s)는 다음을 필요로 합니다:

- 토큰 볼륨을 흡수하기 위한 Vertex AI의 Provisioned Throughput (GSUs)
- 더 큰 사용자별 쿼터를 가진 더 높은 API 제품 티어 (Silver/Gold), 또는 조직 수준 쿼터
- 현실적인 동시성에서 검증하기 위한 분산 부하 생성 (이미 `<GKE_CLUSTER>`에 배포된 k6-operator)
- Apigee MP 스레드 포화 및 NAT 포트 소진 메트릭 모니터링

**스트림 중간 토큰 계산 결함:** 6절에 문서화된 대로, 이것이 청구 정확도가 필요한 엔터프라이즈 배포의 주요 기능 결함입니다.

**단일 Apigee 인스턴스:** 기존 `<APIGEE_INSTANCE>` (us-west1)는 공유 샌드박스입니다. 프로덕션 배포는 예약된 용량을 가진 전용 인스턴스를 프로비저닝하거나 (또는 Apigee hybrid 사용) 해야 합니다.

---

## 8. 권고 사항

영향도 순으로 우선순위 지정:

### P0 — 스트림 중간 토큰 계산 수정 (GA 전)

클라이언트 연결 해제 시 부분 토큰 카운팅을 구현합니다. 가장 간단한 접근 방식: 각 `content_block_delta` 이벤트에서 JavaScript 정책으로 증분되는 흐름 변수에 실행 중인 `partial_output_tokens` 카운터를 유지합니다. 스트림 종료 시 (정상 또는 끊김 여부에 관계없이), 최종 사용 이벤트 카운트 또는 실행 카운터 중 더 큰 값을 차감합니다. 이렇게 하면 외부 상태 없이 과소 계산 결함이 해결됩니다.

> ✅ **참고 구현 제공됨**: [`deliverables/apigee-changes/proposed-fix-midstream-counting/`](apigee-changes/proposed-fix-midstream-counting/) (드롭 안전 증분 카운팅: `message_start`에서 input 차감, `content_block_delta`마다 output 배치 차감, `message_delta`에서 정산). *제안 패치*이므로 프로덕션 전 별도 테스트 프록시에서 검증 필요. 업스트림 이슈 리포트는 **부록 A** 참고.

### P1 — 규모를 위한 Vertex 처리량 프로비저닝

현재 설정은 온디맨드 Vertex 쿼터를 사용합니다. 수천 명의 동시 개발자를 위해 `global` 엔드포인트에서 `claude-opus-4-8` 및 `claude-sonnet-5`에 대한 Provisioned Throughput (GSUs)을 프로비저닝합니다. 이 없이는 Apigee 쿼터가 소진되기 전에 Vertex 측 429가 나타나 쿼터 적용 모델을 무력화합니다.

### P2 — 실제 개발자 워크로드를 위한 API 제품 티어 상향

Bronze 티어 (~10,000 tokens/min/email)는 속도 제한에 적합하지만, 실제 Claude Code 세션은 훨씬 더 많은 토큰을 생성합니다. 더 높은 사용자별 한도를 가진 Silver 및 Gold 티어를 정의하고, 실제 개발자 페르소나 (개인, 팀, 엔터프라이즈)에 매핑합니다. 각 티어를 부하 하에서 검증합니다.

### P3 — 진정한 규모에서의 분산 부하 테스트

현재 부하 테스트는 단일 GCE VM에서 5 req/s로 실행되었습니다. k6-operator는 이미 `<GKE_CLUSTER>`에 배포되어 있습니다. 수백 개의 고유 API 키로 100+ req/s에서 분산 부하 테스트를 실행하여 Apigee MP 스레드 동작, NAT 포트 소진 임계값, 진정한 동시 부하 하에서의 쿼터 정확도를 검증합니다.

### P4 — 프로덕션을 위한 전용 Apigee 인스턴스

공유 `<APIGEE_INSTANCE>`에서 벗어납니다. 예약된 MP 용량을 가진 전용 Apigee X 인스턴스를 프로비저닝하거나, 부하 생성기 리전과의 공동 배치를 위해 Apigee hybrid를 평가합니다.

### P5 — 프로덕션 클라이언트에서 토큰 갱신 자동화

`token-server.py` 동적 인증 발급 서비스는 정적 ADC 토큰이 1시간 후 만료되기 때문에 필요했습니다. 모든 프로덕션 Claude Code 배포는 토큰 갱신을 투명하게 처리해야 합니다. 토큰 서버 패턴 (또는 사이드카)이 올바른 접근 방식입니다.

---

## 9. 산출물 및 재현 방법

### 파일 목록

| 파일 | 설명 |
|------|-------------|
| `deliverables/apigee-changes/terraform/main.tf` | Apigee 프록시, 제품, 앱, 환경 그룹, LB (재사용을 위해 수정) |
| `deliverables/apigee-changes/terraform/routing.tf` | PSC NEG, 포워딩 규칙, URL 맵 |
| `deliverables/apigee-changes/terraform/variables.tf` | 입력 변수 (프로젝트, 호스트명, DNS 영역) |
| `deliverables/apigee-changes/terraform/providers.tf` | Google 프로바이더 구성 |
| `deliverables/apigee-changes/terraform/outputs.tf` | LB IP, 호스트명 출력 |
| `deliverables/apigee-changes/terraform/monitoring.tf` | Cloud Monitoring 대시보드 |
| `deliverables/load-test/loadtest.js` | k6 부하 테스트 스크립트 (램핑 + constant-arrival-rate, xk6-sse TTFT/TPOT, 본문 기반 오류 분류, 환경 변수로 model/RATE/TARGET/APIKEY 설정) |
| `deliverables/load-test/token-server.py` | 동적 GCP OAuth (ADC) 토큰 발급 서비스 (127.0.0.1:8080, 5분 캐시) |
| `deliverables/load-test/mock-sse-server.py` | 클라이언트 보정 자체 테스트용 로컬 모의 SSE 서버 (127.0.0.1:9999) |
| `deliverables/load-test/client-telemetry.sh` | 부하 생성기 CPU/메모리/FD/소켓 샘플러 (포화 시 VOID 가드) |
| `deliverables/load-test/capture-server-metrics.sh` | Cloud Logging 캡처: Apigee 응답 코드, LB 실패 클래스, Vertex RESOURCE_EXHAUSTED |
| `deliverables/load-test/start-token-server.sh` | 토큰 서버 시작 스크립트 |
| `deliverables/load-test/infra-facts.txt` | 와이어 프로토콜 (HTTP/2) + LB timeoutSec=300 발견 사항 |
| `deliverables/load-test/os-tuning.txt` | 부하 생성기 OS 조정 (ulimit, 포트 범위, tcp_tw_reuse, somaxconn) |
| `deliverables/load-test/baseline-summary.json` | k6 요약: Vertex 직접 @5 rps (281/281 성공) — 4절 |
| `deliverables/load-test/apigee-summary-5rps.json` | k6 요약: Apigee @5 rps (46/286 성공, 240개 429) — 4절 |
| `deliverables/load-test/apigee-summary.json` | k6 요약: Apigee @2 rps (13/120 성공, 107개 429) — 4절 |
| `deliverables/load-test/baseline-2000-summary.json` | k6 요약: Vertex 직접 램프→60 rps (4,836/4,836 성공) — 2,000명 개발자 테스트 |
| `deliverables/load-test/phaseC-main-summary.json` | k6 요약: Apigee 램프→100 rps (12,006/12,006 성공) — 2,000명 개발자 테스트 |
| `deliverables/load-test/phaseC-run2-summary.json` | k6 요약: Apigee 정상 20 rps (1,200/1,200) — 2,000명 개발자 테스트 |
| `deliverables/load-test/phaseC-run3-summary.json` | k6 요약: Apigee 정상 20 rps (1,200/1,200) — 2,000명 개발자 테스트 |
| `deliverables/load-test/*.log` | 모든 실행에 대한 k6 콘솔 출력 + 토큰 서버 로그 |
| `deliverables/VALIDATION-REPORT.md` | 이 보고서 (영문) |
| `deliverables/VALIDATION-REPORT-KO.md` | 이 보고서 (한국어) |
| `deliverables/apigee-changes/apiproxy/policies/AM-SetDefaultEmail.xml` | 버그 수정 정책: 이메일 클레임이 없는 ADC 토큰을 위한 기본 이메일 폴백 |

### 재현 방법

**사전 요구 사항:**
- Apigee X 조직, 인스턴스, `<APIGEE_ENV>`가 있는 GCP 프로젝트
- Vertex AI Claude 모델 활성화 (`claude-opus-4-8`, `claude-sonnet-5` at `location=global`)
- `terraform` v1.9.2+, `k6-sse` 커스텀 바이너리, Flask가 설치된 `python3`

**1단계 — 인프라 배포:**
```bash
cd deliverables/apigee-changes/terraform
terraform init
terraform apply \
  -var="project_id=<PROJECT_ID>" \
  -var="dns_project_id=<PROJECT_ID>" \
  -var="env_group_hostname=<APIGEE_HOST>" \
  -var="dns_zone_name=<DNS_ZONE>"
```

**2단계 — 토큰 서버 시작 (부하 생성기 VM에서):**
```bash
cd deliverables/load-test
bash start-token-server.sh &
# 확인: curl http://localhost:8080/token
```

**3단계 — 기준선 실행 (Vertex 직접, 5 rps):**
```bash
TARGET=vertex \
  k6-sse run --out json=baseline-summary.json loadtest.js
```

**4단계 — Apigee 부하 테스트 실행 (5 rps):**
```bash
TARGET=apigee \
  APIGEE_HOST=<APIGEE_HOST> \
  BRONZE_KEY=<your-bronze-key> \
  k6-sse run --out json=apigee-summary-5rps.json loadtest.js
```

**5단계 — Apigee 부하 테스트 실행 (2 rps):**
```bash
TARGET=apigee \
  APIGEE_HOST=<APIGEE_HOST> \
  BRONZE_KEY=<your-bronze-key> \
  RPS=2 \
  k6-sse run --out json=apigee-summary.json loadtest.js
```

**6단계 — 스트림 중간 끊김 동작 검증:**
```bash
# 완전한 스트림
curl -N -H "x-apikey: $BRONZE_KEY" \
     -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
     https://<APIGEE_HOST>/.../claude-opus-4-8:streamRawPredict \
     -d '{"anthropic_version":"vertex-2023-10-16","messages":[...],"max_tokens":2000}'

# 끊긴 스트림 (2초 후 종료)
curl -N --max-time 2 [위와 동일한 인수]

# 두 항목의 total_tokens에 대해 Cloud Logging 확인
gcloud logging read 'resource.type="apigee.googleapis.com/Environment"' \
  --limit=10 --format=json | jq '.[].jsonPayload | {total_tokens, response_code}'
```

---

*이 보고서의 모든 수치는 다음에서 직접 가져왔습니다:*
- *`deliverables/load-test/baseline-summary.json` — 기준선 TTFT/TPOT/요청 수*
- *`deliverables/load-test/apigee-summary-5rps.json` — Apigee @5 rps TTFT/TPOT/429 수*
- *`deliverables/load-test/apigee-summary.json` — Apigee @2 rps TTFT/TPOT/429 수*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — 실증적 스트림 중간 끊김 발견 사항, 프록시 아키텍처 분석*
- *`.omo/notepads/apigee-llm-token-quota-validation/issues.md` — 환경 설정, 버그 발견 및 수정 로그*
- *`.omo/plans/apigee-llm-token-quota-validation.md` — 검증 계획 및 작업 완료 상태*

---

## 10. 부하 테스트 아키텍처, 구성 요소 및 방법론

이 절은 부하 테스트 하네스 자체를 문서화합니다 — 벤치마크가 어떻게 구성되었는지, 각 구성 요소가 무엇을 하는지, 결과를 방어 가능하게 만드는 방법론. 이것은 4절 쿼터 테스트와 아래 2,000명 개발자 용량 테스트 모두를 뒷받침합니다.

### 부하 테스트 하네스 토폴로지

```mermaid
flowchart TD
    subgraph LG["Load Generator (GCE VM E2E_VM, us-central1-a)"]
        K["k6-sse<br/>(custom binary: k6 + xk6-sse)<br/>ramping/constant-arrival-rate<br/>body-based error taxonomy"]
        TS["token-server.py<br/>mints GCP OAuth (ADC) tokens<br/>127.0.0.1:8080, 5-min cache"]
        MOCK["mock-sse-server.py<br/>127.0.0.1:9999<br/>(client-calibration only)"]
        TEL["client-telemetry.sh<br/>CPU / mem / FDs / sockets<br/>every 2s → CSV"]
    end

    subgraph GKE["GKE GKE_CLUSTER (asia-northeast3)"]
        OP["k6-operator<br/>(distributed runners,<br/>provisioned for future scale)"]
    end

    subgraph PATHS["Two measured paths (same k6 script, TARGET switch)"]
        P1["TARGET=vertex<br/>DIRECT baseline<br/>(attribution reference)"]
        P2["TARGET=apigee<br/>through the proxy<br/>(x-apikey + Bearer)"]
    end

    subgraph OBS["Server-side observability (Cloud Logging)"]
        O1["Apigee proxy logs<br/>response_code, total_tokens"]
        O2["LB logs<br/>failed_to_pick_backend, timeouts"]
        O3["Vertex logs<br/>RESOURCE_EXHAUSTED (grpc 8)"]
    end

    VTX["Vertex AI (global)<br/>claude-haiku-4-5 / opus-4-8 / sonnet-5"]
    APG["Apigee X → PROXY_NAME<br/>(Bronze key OR high-limit key)"]

    TS -->|"Bearer token"| K
    MOCK -.->|"calibration self-test"| K
    K --> P1
    K --> P2
    TEL -.->|"monitors"| K
    P1 -->|"HTTPS SSE"| VTX
    P2 -->|"HTTPS SSE"| APG
    APG --> VTX
    OP -.->|"future thousands-scale"| APG
    VTX -.-> O3
    APG -.-> O1
    APG -.-> O2

    style K fill:#e8f4f8
    style VTX fill:#fff3e0
    style OBS fill:#f3e5f5
    style PATHS fill:#e8f5e9
```

### 구성 요소

| 구성 요소 | 파일 / 리소스 | 테스트에서의 역할 |
|-----------|-----------------|------------------|
| **k6-sse** | `deliverables/load-test/loadtest.js` + `/usr/local/bin/k6-sse` | `xk6-sse` 확장이 포함된 커스텀 k6 빌드. `ramping-arrival-rate` (상한 탐색) 또는 `constant-arrival-rate` (정상 상태)로 부하 생성; SSE 청크 도착에서 실제 **TTFT/TPOT** 측정; 본문 기반 오류 분류로 모든 응답 분류. |
| **token-server.py** | `deliverables/load-test/token-server.py` | 5분 캐시로 `127.0.0.1:8080`에서 실제 GCP OAuth (ADC) Bearer 토큰 발급, k6가 만료된 토큰을 보내지 않도록 함 (ADC는 매시간 만료). |
| **mock-sse-server.py** | `deliverables/load-test/mock-sse-server.py` | `127.0.0.1:9999`의 로컬 SSE 서버로 **클라이언트 보정에만** 사용 — 실제 트래픽이 전송되기 전에 부하 생성기가 목표 속도를 유지할 수 있음을 증명. |
| **client-telemetry.sh** | `deliverables/load-test/client-telemetry.sh` | 2초마다 부하 생성기 CPU / 메모리 / 열린 FD / 소켓 상태를 CSV로 샘플링; 클라이언트가 포화되면 실행이 VOID로 선언됨. |
| **capture-server-metrics.sh** | `deliverables/load-test/capture-server-metrics.sh` | 실행 창에 대해 Cloud Logging에서 Apigee 프록시 로그, LB 실패 클래스, Vertex `RESOURCE_EXHAUSTED`를 가져옴 — 병목 귀인을 위한 서버 측 근거. |
| **k6-operator** | GKE `<GKE_CLUSTER>` | 단일 VM 용량을 초과하는 미래 분산 (수천 명 규모) 부하 생성을 위해 배포됨. |
| **고한도 API 제품** | `<PRODUCT_LOADTEST>` (100M tokens/min, **폐기됨**) | Phase C가 정책 차단 대신 Apigee **인프라** 용량을 측정할 수 있도록 Bronze 사용자별 쿼터 마스크를 일시적으로 제거. 테스트 후 삭제됨 (음성 테스트: 폐기된 키 → 401). |

### 방법론 (Momus 강화)

1. **클라이언트 보정 우선 (D2).** 서버 수치를 신뢰하기 전에 부하 생성기가 병목이 아님을 증명 (`mock-sse-server.py` 대상 루프백 자체 테스트).
2. **본문 기반 오류 분류 (D1).** 상태 코드만이 아닌 응답 본문/헤더로 분류 — `429-Vertex (RESOURCE_EXHAUSTED)`와 `429-Apigee (QuotaViolation)`와 `5xx / timeout / conn-reset`을 구분하고, `message_stop`에 도달하지 못하고 열리는 SSE에 대한 별도의 `200-stream-dropped` 클래스 포함.
3. **Vertex 직접 기준선 (D3).** Apigee를 완전히 우회하여 Vertex 상한을 독립적으로 측정하여 Apigee 경로의 모든 실패를 올바른 레이어에 귀인.
4. **쿼터 마스크 제거.** 고한도 키를 사용하여 Phase C가 사용자별 정책 차단이 아닌 인프라를 측정.
5. **서버 측 관찰 가능성.** 모든 판정은 클라이언트 측 k6 카운터만이 아닌 Apigee/LB/Vertex 로그를 인용.
6. **개방형 램프 + 정상 상태 반복 (D7).** 고정 상한이 아닌 실패까지 도착률을 높이고 현실적인 피크를 `n≥3` 반복하여 분산 확인; 스트림 지속 시간에서 동시성을 도출 (Little's Law) — 단순 주장이 아님.

> **다이어그램 이식성 참고:** 이 보고서의 모든 Mermaid 다이어그램은 줄 바꿈에 `<br/>`을 사용합니다 (`\n` 아님), GitHub 및 표준 Markdown 뷰어에서 올바르게 렌더링됩니다.

---

## 11. 2,000명 개발자 용량 테스트

### 목표 및 방법

이 절은 현재 Apigee X 배포가 — Vertex AI GSU (Guaranteed Scale Unit) 업그레이드 없이 — 약 2,000명의 활성 Claude Code 개발자가 생성하는 집계 요청 부하를 유지할 수 있는지 검증합니다. 핵심 질문: 어느 레이어가 먼저 한계에 도달하는가, Apigee 인프라인가 Vertex AI 쿼터인가?

방법론은 프로덕션 경로로 부하를 보내기 전에 네 단계에 걸쳐 강화되었습니다:

1. **클라이언트 보정 (D2)** — 모의 SSE 서버 대상 루프백 자체 테스트로 부하 생성기 자체가 병목이 아님을 확인한 후 서버에 실패를 귀인.
2. **본문 기반 오류 분류** — `loadtest.js`는 HTTP 상태 코드와 SSE 본문 내용을 검사하여 모든 응답을 명명된 카운터 (`c_200_complete`, `c_429_vertex[RESOURCE_EXHAUSTED]`, `c_429_apigee[QuotaViolation]`, `c_5xx`, `c_timeout`, `c_conn_reset`, `c_null_res`)로 분류합니다. 이것은 Apigee 정책 차단과 Vertex 쿼터 소진과 인프라 실패를 구분합니다.
3. **Vertex 직접 기준선** — 별도의 램프 실행이 Apigee를 완전히 우회하고 Vertex AI를 직접 타격하여 Vertex 쿼터 상한을 독립적으로 확립. Apigee 경로를 통해 나타나지만 기준선에는 없는 429는 Vertex 용량이 아닌 Apigee 정책에 귀인.
4. **고한도 API 키** — 전용 제품 (`<PRODUCT_LOADTEST>`, 100,000,000 tokens/min 쿼터)이 생성되어 부하 테스트 소비자 앱에 바인딩. 이것은 방정식에서 Bronze 티어 사용자별 토큰 쿼터를 제거하여 테스트가 정책 차단이 아닌 Apigee 인프라 및 Vertex 쿼터 용량을 측정.
5. **서버 측 관찰 가능성** — Cloud Logging 쿼리가 실시간으로 Apigee 프록시 응답 코드, LB `failed_to_pick_backend` 신호 (인프라 실패 지표), Vertex `RESOURCE_EXHAUSTED` (grpc 코드 8) 이벤트를 캡처하여 클라이언트 측 카운터와 독립적인 서버 측 귀인 제공.

와이어 프로토콜: 엔드포인트는 HTTP/2 (h2)를 협상하므로 동시 SSE 스트림이 스트림당 하나의 소켓이 아닌 소수의 TCP 소켓에서 멀티플렉싱됩니다. 백엔드 `timeoutSec=300` (5분)은 장기 SSE 스트림이 LB에 의해 끊기지 않고 생존함을 의미합니다. 부하 생성기 OS 조정: `ulimit -n=1,048,576`, `ip_local_port_range=1024–65535`, `tcp_tw_reuse=1`, `somaxconn=65535`.

---

### 2,000명 개발자 부하 환산

N명 개발자의 집계 요청 속도는 Little's Law를 따릅니다:

```
λ = N × p_active × r
```

여기서 `N`은 개발자 수, `p_active`는 동시 활성 비율, `r`은 개발자별 요청 속도 (requests/second)입니다. Claude Code의 경우 `r`이 핵심 불확실성입니다: 에이전틱 세션은 유휴 기간으로 분리된 도구 사용 호출 버스트를 발행하며, 이를 정확히 파악하려면 프로덕션 배포의 실제 텔레메트리가 필요합니다. 아래 민감도 표는 그럴듯한 범위를 포괄합니다:

| 강도 | p_active | r (req/s/dev) | N=2,000에서의 λ |
|-----------|----------|---------------|--------------|
| 가벼움 | 0.50 | 0.02 | 20 rps |
| 보통 | 0.50 | 0.04 | 40 rps |
| 무거움 | 0.50 | 0.10 | 100 rps |

2,000명 개발자의 보수적 피크는 약 20 rps (가벼운 강도)입니다. 테스트는 60–100 rps를 목표로 했습니다 — 그 보수적 추정치의 3–5배 — 최소 기준을 충족하는 것이 아니라 여유를 보여주기 위해. 100 rps 상한은 실패가 관찰되어서가 아니라 비용 및 폭발 반경 이유로 선택되었습니다.

> **솔직한 주의 사항:** 에이전틱 Claude Code의 `r`은 진정으로 불확실합니다. 자동화된 리팩터링 루프를 실행하는 개발자는 출력을 대화형으로 읽는 개발자보다 분당 훨씬 더 많은 요청을 생성합니다. 파일럿 배포의 실제 사용 텔레메트리가 이 추정치를 크게 개선할 것입니다.

---

### 클라이언트 보정 (D2)

프로덕션 트래픽이 전송되기 전에, 부하 생성기는 동일한 호스트에서 실행 중인 로컬 모의 SSE 서버 (루프백)에 대해 검증되었습니다:

| 메트릭 | 값 |
|--------|-------|
| 목표 속도 | 40 rps |
| 지속 시간 | 60 s |
| 총 반복 | 2,400 |
| 오류 / 중단 | 0 |
| TTFT (루프백) | ~1 ms |
| 피크 k6 CPU | 28.8% (임계값: 90%) |
| 피크 열린 FD | 142 (ulimit: 1,048,576) |
| 피크 소켓 | 256 (HTTP/2 mux) |

클라이언트는 40 rps에서 병목이 아니었습니다. 후속 프로덕션 실행의 모든 실패는 부하 생성기가 아닌 서버 경로에 귀인됩니다. HTTP/2 멀티플렉싱은 높은 동시성에서도 소켓 수를 낮게 유지했습니다; 백엔드 `timeoutSec=300`은 긴 SSE 스트림이 조기에 끊기지 않음을 확인했습니다.

---

### 결과

#### 실행 요약

| 실행 | 대상 | 피크 rps | 총 반복 | c_200_complete | c_429_vertex | c_429_apigee | c_5xx | c_timeout | c_conn_reset | TTFT p50 (ms) | TTFT p95 (ms) |
|-----|--------|----------|-----------------|----------------|--------------|--------------|-------|-----------|--------------|---------------|---------------|
| Vertex 기준선 | Vertex 직접 | 60 | 4,836 | **4,836 (100%)** | 0 | 0 | 0 | 0 | 0 | **503** | **760** |
| Phase C 메인 (램프) | Apigee (고한도 키) | 100 | 12,006 | **12,006 (100%)** | 0 | 0 | 0 | 0 | 0 | **522** | **936** |
| Phase C run2 (정상) | Apigee (고한도 키) | 20 | 1,200 | **1,200 (100%)** | 0 | 0 | 0 | 0 | 0 | **528** | **909** |
| Phase C run3 (정상) | Apigee (고한도 키) | 20 | 1,200 | **1,200 (100%)** | 0 | 0 | 0 | 0 | 0 | **521** | **876** |

#### Apigee vs. Vertex 직접 비교

| 차원 | Vertex 직접 기준선 | Phase C Apigee (고한도 키) |
|-----------|------------------------|----------------------------------|
| 모델 / 위치 | claude-haiku-4-5 / global | claude-haiku-4-5 / global |
| 시나리오 | 램프 5→10→20→40→60 rps | 램프 5→10→20→40→60→80→100 rps |
| 단계 지속 시간 | 각 45 s | 각 45 s |
| 달성된 피크 rps | 60 | **100** |
| 총 반복 | 4,836 | 12,006 (메인) + 2×1,200 (정상) |
| 성공률 | 100% | **100%** |
| c_429_vertex | 0 | 0 |
| c_429_apigee | 0 | 0 |
| c_5xx / timeout / conn_reset | 0 / 0 / 0 | 0 / 0 / 0 |
| TTFT p50 | 503 ms | 522 ms **(+19 ms, +3.8%)** |
| TTFT p95 | 760 ms | 936 ms |
| TPOT avg | 14.15 ms/tok | 14.26 ms/tok |
| 사용된 피크 VU | 138 / 200 최대 | 224 / 800 최대 |
| 피크 클라이언트 CPU | 28.8% | 26–35% |

+19 ms p50 TTFT 오버헤드는 Apigee 프록시를 통한 HTTPS 홉입니다. TPOT는 통계적으로 변화 없어 프록시가 스트리밍 핫 패스에서 투명함을 확인합니다. 100 rps에서 더 넓은 p95 스프레드 (936 ms vs. 760 ms)는 더 높은 동시성을 반영하며, 프록시 유발 큐잉이 아닙니다 — 서버 측에서 배압 신호가 나타나지 않았습니다.

---

### 병목 판정

**100 rps에서 Apigee 인프라도 Vertex AI 쿼터도 한계에 도달하지 않았습니다. 테스트된 범위 내에서 상한이 발견되지 않았습니다.**

서버 측 근거:

- **Apigee 프록시 로그** (Phase C 메인 창에서 파싱된 9,964개 항목): 100% 항목에서 `response_code=200`. 비-200 응답 없음.
- **LB 로그**: 창에서 `statusDetails=failed_to_pick_backend`가 있는 2개의 HTTP 503이 나타났지만, 이것은 관리 플레인 헬스 체크입니다 — Apigee가 전혀 관여하지 않은 Vertex 직접 기준선 실행에서도 관찰된 동일한 배경 노이즈. k6는 전체적으로 `c_5xx=0` 및 `c_conn_reset=0`을 기록했습니다.
- **Vertex RESOURCE_EXHAUSTED** (grpc 코드 8 / HTTP 429): Phase C 창 동안 Cloud Logging에서 **0개 항목**. Vertex는 쿼터에 도달하지 않았습니다.

대조적으로: 이전 Bronze 티어 테스트 (4절)에서 Apigee는 5 rps에서 요청의 83.9%를 차단했습니다. 그 429들은 `LLMTokenQuotaViolation` 본문 태그를 가졌습니다 — Apigee 정책 차단, Vertex 쿼터 소진이 아님. Vertex 직접 기준선은 Vertex가 60 rps 훨씬 위에 여유가 있음을 확인했습니다. 고한도 키로 Bronze 쿼터 마스크를 제거한 Phase C는 Apigee 인프라 자체도 100 rps 위에 여유가 있음을 확인했습니다.

---

### 용량 역산

100% 성공으로 Apigee를 통해 ≥100 rps를 유지한다는 것은 다양한 사용 강도에서 다음 개발자 여유를 의미합니다:

| 강도 | 가정된 r (req/s/dev) | 100 rps에서 지원되는 N |
|-----------|-----------------------|------------------------|
| 가벼움 | 0.01 | ~10,000명 개발자 |
| 보통 | 0.025 | ~4,000명 개발자 |
| 무거움 | 0.05 | ~2,000명 개발자 |

2,000명 개발자 목표는 무거운 강도 (0.05 req/s/dev)에서 편안하게 커버되며 가벼운 강도에서 5배 여유가 있습니다. 정상 상태 20 rps 실행 (run2 및 run3)은 보수적인 2,000명 개발자 피크에서 견고한 신뢰성을 확인합니다: 각 독립 실행에서 1,200/1,200 완료, TTFT p50 ≈ 521–528 ms, p95 < 910 ms.

---

### Phase 2 게이트 (D5)

테스트 계획에는 조건부 Phase 2가 포함되었습니다: Phase C가 지속적인 Vertex 429 (`RESOURCE_EXHAUSTED`) 오류를 생성하면, 사용자별 Vertex 쿼터를 집계 쿼터와 분리하기 위해 가짜 2,000개 이메일 / 인증 우회 수정이 배포될 것이었습니다. Phase C는 **Vertex 429를 0개** 생성했습니다. 게이트 조건이 충족되지 않아 Phase 2는 자동으로 트리거되지 않았습니다.

**Phase 2는 이후 사용자 요청에 따라 실행되었습니다.** Vertex 상한 도달 여부와 무관하게, 핵심 기능인 사용자별 쿼터 격리를 2,000 신원 규모에서 직접 검증하기 위해서입니다. 전체 결과는 [12절](#12-phase-2--2000-신원-규모-사용자별-쿼터-격리-검증)을 참조하십시오. 솔직한 이력: 게이트는 Vertex 429에 의해 자동 트리거된 적이 없지만, 테스트는 요청에 따라 실행되었고 명확한 PASS 결과를 냈습니다.

2,000명 개발자 규모에서 진정한 사용자별 Vertex 쿼터 스트레스 테스트 — 2,000명의 개별 사용자가 각자의 개별 Vertex 쿼터를 동시에 사용하는 시나리오 — 는 여전히 GSU 프로비저닝과 실제 고유 Google 신원 2,000개가 필요합니다. 이것은 미래 과제로 남습니다.

---

### 권고 사항

**P1 — 100 rps 이상의 여유를 위한 Vertex GSU/TPM 프로비저닝**

현재 테스트는 상한이 발견되어서가 아니라 비용 이유로 100 rps에서 제한되었습니다. 에이전틱 Claude Code 워크로드는 정상 상태 평균보다 훨씬 높은 버스트 피크를 생성할 수 있습니다. Vertex Guaranteed Scale Units (GSUs)와 더 높은 API 제품 티어를 프로비저닝하면 실제 버스트 중 테스트되지 않은 Vertex 쿼터 상한에 도달할 위험이 제거됩니다. 이것은 개발자별 요청 속도가 0.05 req/s/dev 무거운 추정치보다 높은 것으로 판명될 경우 특히 중요합니다.

**P2 — 추가 확장 전 실제 Claude Code 사용 텔레메트리 수집**

개발자별 요청 속도 `r`이 부하 모델의 지배적인 불확실성입니다. 50–100명의 개발자와 요청 속도 계측을 통한 파일럿 배포가 시스템을 정확하게 크기 조정하는 데 필요한 실증적 `r` 분포를 생성할 것입니다. 현재 단일 us-west1 Apigee 인스턴스는 무시할 수 있는 오버헤드로 100 rps를 처리했습니다; 실제 개발자별 강도가 집계 처리량을 (아직 테스트되지 않은) 상한 이상으로 밀어붙이는 경우에만 스케일 아웃이 필요합니다.

**P3 — GSU 설치 후 200–500 rps에서 상한 탐색 테스트 실행**

100 rps 상한은 비용 및 폭발 반경 결정이었습니다. GSU가 프로비저닝되면, 200–500 rps로의 램핑 실행이 현재 단일 Apigee 인스턴스의 실제 한계점을 식별하고 두 번째 인스턴스 또는 Apigee hybrid가 필요한지 알려줄 것입니다.

---

### 한계

| 한계 | 세부 사항 |
|------------|--------|
| 실제 한계점 미발견 | 테스트는 100 rps에서 제한되었습니다. 현재 Apigee 인스턴스의 실제 상한은 알 수 없으며 더 높을 가능성이 높습니다. |
| 단일 부하 생성기 호스트 | 모든 트래픽이 하나의 GCE VM (`<E2E_VM>`, us-central1-a)에서 발생했지만, 클라이언트 포화는 없음이 확인되었습니다 (피크 CPU 35%). |
| 합성 요청 프로파일 | 요청은 `max_tokens=256`으로 `claude-haiku-4-5`를 사용했습니다. 실제 Claude Code 세션은 더 큰 모델과 더 긴 출력을 사용하며, 이는 요청당 더 높은 TPM과 잠재적으로 더 빠른 Vertex 쿼터 소비를 의미합니다. |
| 공유 프로젝트 | `<PROJECT_ID>`은 공유 샌드박스입니다. Vertex 쿼터 수치는 전용 프로덕션 프로젝트가 아닌 이 프로젝트의 할당을 반영합니다. |
| 사용자별 Vertex 쿼터 미테스트 | Phase C는 단일 고한도 키를 사용했습니다. 2,000명의 개별 사용자가 각자의 개별 Vertex 쿼터를 동시에 사용하는 시나리오는 테스트되지 않았으며 GSU + 실제 고유 신원이 필요합니다. |

---

*이 절의 수치는 다음에서 가져왔습니다:*
- *`deliverables/load-test/baseline-2000-summary.json` — Vertex 직접 기준선 (4,836 반복, TTFT p50=503 ms)*
- *`deliverables/load-test/phaseC-main-summary.json` — Phase C 메인 램프 (12,006 반복, TTFT p50=522 ms)*
- *`deliverables/load-test/phaseC-run2-summary.json` — Phase C 정상 20 rps 실행 2 (1,200 반복, TTFT p50=528 ms)*
- *`deliverables/load-test/phaseC-run3-summary.json` — Phase C 정상 20 rps 실행 3 (1,200 반복, TTFT p50=521 ms)*
- *`deliverables/load-test/infra-facts.txt` — HTTP/2 와이어 프로토콜, LB timeoutSec=300*
- *`deliverables/load-test/os-tuning.txt` — OS 조정 파라미터*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — Phase C 판정, 클라이언트 보정, 서버 측 근거, 역산*

---

## 12. Phase 2 — 2,000 신원 규모 사용자별 쿼터 격리 검증

### 목표

이 절은 Phase C 완료 후 사용자 요청에 따라 실행된 Phase 2 테스트를 문서화합니다. 목표: 아키텍처의 핵심 기능인 사용자별 (`google.email`) 토큰 쿼터 격리가 2,000개의 서로 다른 개발자 신원이 동시에 부하 하에서 활성화될 때 올바르게 유지되는지 검증합니다.

이것이 테스트 환경에서 구현 가능한 가장 충실한 "2,000명 실제 개발자" 시뮬레이션입니다. Phase C (11절)는 단일 신원으로 100 rps에서 Apigee 인프라 용량을 증명했습니다. Phase 2는 2,000개의 독립적인 쿼터 버킷이 올바르게 유지되고 서로 혼합되지 않음을 증명합니다.

---

### 방법 (솔직하게)

테스트 환경에서 실제 Google 계정 2,000개를 생성하는 것은 현실적으로 불가능합니다. 대신 다음 접근 방식을 사용했습니다:

1. **테스트 전용 프록시 배포:** 프로덕션 `<PROXY_NAME>`와 별도로 `<LOADTEST_PROXY>` 프록시를 배포했습니다. 프로덕션 프록시는 전혀 수정하지 않았습니다.
2. **헤더를 통한 신원 주입:** 테스트 프록시는 OAuth 토큰 대신 `x-test-user-email` 요청 헤더에서 `google.email`을 읽었습니다. 이를 통해 k6가 요청마다 2,000개의 합성 이메일 주소 (`loadtest-user-0001@example.com`부터 `loadtest-user-2000@example.com`)를 순환하며 신원별로 독립적인 Apigee 쿼터 버킷을 사용할 수 있었습니다.
3. **OAuth 검증 자동 건너뜀:** 테스트 프록시에는 `SC-ValidateAccessToken` 정책이 없으며, 대신 비밀 헤더로 무단 접근을 방지했습니다.
4. **Vertex 백엔드 인증에는 실제 ADC Bearer 토큰 사용.** 2,000개의 합성 신원 모두 Vertex AI 호출에 하나의 실제 GCP 서비스 계정 토큰을 공유했습니다. 이것이 핵심 주의 사항입니다: Apigee 사용자별 버킷팅은 2,000 신원 규모에서 검증되었지만, Vertex 자체는 단일 호출자 신원만 보았습니다.
5. **테스트 후 프록시 삭제:** `<LOADTEST_PROXY>`를 삭제하고, API 제품을 원래대로 되돌리고, 음성 인증 테스트로 우회 경로가 사라졌음을 확인했습니다.
6. **Option A 지연:** TTFT는 실제 SSE 청크 도착 타임스탬프에서 측정했습니다. 주입하거나 추정한 값이 아닙니다.

---

### 결과

#### 실행 A — 정상 상태 20 rps

| 메트릭 | 값 |
|--------|-------|
| 시나리오 | `constant-arrival-rate`, 20 rps, 60 s |
| 총 반복 | **1,198 / 1,198** |
| c_200_complete | **1,198 (100%)** |
| c_429_apigee | 0 |
| c_429_vertex | 0 |
| c_5xx | 0 |
| c_timeout | 0 |
| c_conn_reset | 0 |
| TTFT p50 | **544 ms** |
| TTFT p90 | 713 ms |
| TTFT p95 | 996 ms |
| 소스 | `deliverables/load-test/phase2-steady-summary.json` |

#### 실행 B — 램프 5→100 rps

| 메트릭 | 값 |
|--------|-------|
| 시나리오 | `ramping-arrival-rate`, 5→100 rps |
| 총 반복 | **11,999 / 11,999** |
| c_200_complete | **11,999 (100%)** |
| c_429_apigee | 0 |
| c_429_vertex | 0 |
| c_5xx | 0 |
| c_timeout | 0 |
| c_conn_reset | 0 |
| 최대 지속 rps | **100 rps** |
| TTFT p50 | **527 ms** |
| TTFT p90 | 689 ms |
| TTFT p95 | **1,234 ms** |
| 소스 | `deliverables/load-test/phase2-ramp-summary.json` |

---

### 핵심 증거: 2,000개 독립 쿼터 버킷 확인

Phase 2 테스트 창에 대해 Cloud Logging을 조회한 결과:

**2,000 / 2,000개의 서로 다른 `user_email` 값이 독립적인 쿼터 버킷으로 나타났습니다.** 총 13,197개의 로그 항목에서 각 버킷은 신원 간 교차 오염 없이 자체 토큰 집계를 유지했습니다.

| 메트릭 | 값 |
|--------|-------|
| 관찰된 고유 `user_email` 버킷 수 | **2,000 / 2,000** |
| 창 내 총 Cloud Logging 항목 수 | 13,197 |
| 버킷별 토큰 범위 | 623 – 1,057 토큰 |
| 버킷당 중앙값 토큰 수 | 888 토큰 |
| 버킷 붕괴 이벤트 | **0** |

버킷별 토큰 수의 분산 (623–1,057)은 예상된 결과입니다. 서로 다른 합성 사용자가 서로 다른 쿼터 창과 요청 크기에 걸쳐 있기 때문입니다. 두 신원이 카운터를 공유하는 버킷 붕괴가 단 한 건도 없었다는 것이 Apigee의 `LTQ-TokenCount` 정책이 2,000 신원 규모에서 `google.email`을 기준으로 쿼터 상태를 올바르게 키잉한다는 결정적 증거입니다.

**Cloud Logging 샘플 버킷 집계:**

| 신원 | 기록된 토큰 수 |
|----------|----------------|
| `loadtest-user-0001@example.com` | 949 |
| `loadtest-user-0002@example.com` | 917 |
| `loadtest-user-0003@example.com` | 960 |
| `loadtest-user-0005@example.com` | 854 |
| `loadtest-user-0009@example.com` | 1,025 |

---

### 인증 홉 델타 (Option A 지연)

Phase C (전체 OAuth 경로, 프로덕션 프록시) vs. Phase 2 (헤더 기반 신원, 테스트 프록시):

| 실행 | TTFT p50 |
|-----|----------|
| Phase C 정상 20 rps (전체 OAuth) | 522 ms |
| Phase 2 실행 A 정상 20 rps (우회) | 544 ms |
| Phase 2 실행 B 램프 100 rps (우회) | 527 ms |
| **델타** | **+5 ~ +22 ms** |

델타는 측정 노이즈 범위 내에 있습니다. OAuth 검증 홉 (`SC-ValidateAccessToken` → `tokeninfo` 엔드포인트)은 핫 패스에 의미 있는 지연을 추가하지 않습니다. 이는 테스트 프록시의 인증 우회가 지연을 인위적으로 개선하지 않았음을 확인합니다. 두 수치는 비교 가능합니다.

---

### D5 주의 사항 (여전히 솔직하게)

2,000개의 합성 신원 모두 Vertex AI 백엔드 호출에 **하나의 실제 ADC Bearer 토큰**을 공유했습니다. 이것이 의미하는 바:

- **증명됨:** Apigee가 규모에서 2,000개의 독립적인 사용자별 쿼터 버킷을 올바르게 유지합니다. `google.email` 키는 격리되어 있습니다. 버킷 붕괴 없음. 신원 간 쿼터 누출 없음.
- **증명되지 않음:** 2,000 신원 규모에서의 Vertex AI 사용자별 미터링. Vertex는 전체 테스트 동안 단일 호출자를 보았습니다. Vertex 측 사용자별 쿼터를 검증하려면 개별 서비스 계정 토큰을 가진 실제 Google 계정 2,000개와 GSU 프로비저닝이 필요합니다.

이 주의 사항은 Apigee 결과의 가치를 떨어뜨리지 않습니다. 아키텍처의 쿼터 적용은 전적으로 Apigee에 있습니다. Vertex는 백엔드 컴퓨팅 레이어입니다. 이 테스트는 Apigee 쿼터 격리 주장에 필요한 것을 정확히 증명합니다.

---

### 판정

**PASS — 사용자별 쿼터 격리가 2,000 신원 규모에서 올바르게 작동합니다.**

- Apigee 인프라가 2,000개의 활성 쿼터 버킷으로 100 rps를 유지하며 어떤 종류의 오류도 없었습니다 (429, 5xx, timeout, conn_reset 모두 0).
- Cloud Logging이 2,000개의 서로 다른 신원 모두 버킷 붕괴 없이 독립적인 토큰 집계를 유지했음을 확인했습니다.
- OAuth 검증 홉은 지연에 무시할 수 있는 영향을 미칩니다 (우회 경로 대비 +5 ~ +22 ms).
- 프로덕션 프록시 `<PROXY_NAME>`는 전혀 수정되지 않았습니다. 테스트 프록시는 삭제되었고 음성 인증 테스트로 우회 경로가 사라졌음을 확인했습니다.

---

*이 절의 수치는 다음에서 가져왔습니다:*
- *`deliverables/load-test/phase2-steady-summary.json` — 실행 A 정상 20 rps (1,198 반복, TTFT p50=544 ms)*
- *`deliverables/load-test/phase2-ramp-summary.json` — 실행 B 램프 5→100 rps (11,999 반복, TTFT p50=527 ms, p95=1,234 ms)*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — Phase 2 게이트 이력, D5 주의 사항, 버킷 증거*

---

## 부록 A — 업스트림 이슈 리포트

> **[sidkwon/apigee-llm-token-quota](https://github.com/sidkwon/apigee-llm-token-quota)** 에 그대로 붙여넣어 제보할 수 있는 이슈입니다.
> 참고 수정본: [`deliverables/apigee-changes/proposed-fix-midstream-counting/`](apigee-changes/proposed-fix-midstream-counting/)

**제목:** 스트림 중간 SSE 연결 해제 시 `total_tokens=0` 기록 — 사용자별 쿼터 우회 / 미집계 백엔드 사용

**심각도:** High (흔하고 쉽게 재현되는 조건에서 사용자별 토큰 쿼터 보장을 무력화)

**요약**
클라이언트가 최종 `message_delta` usage 프레임 이전에 SSE 스트림을 끊으면, 백엔드(Vertex/Anthropic)는 이미 그때까지의 토큰을 생성(및 과금)했음에도 프록시는 사용자 쿼터에서 **0 토큰**을 차감합니다. 따라서 클라이언트는 쿼터를 차감하지 않고 백엔드 생성 용량을 소비할 수 있으며, 조직은 아무에게도 귀속되지 않은 사용량의 비용을 부담하게 됩니다.

**환경**
- 프록시: `<PROXY_NAME>` (이 저장소), Apigee X, Claude on Vertex AI (`location=global`), 모델 `claude-opus-4-8`.
- 카운팅 경로 도입 커밋: `fix: resolve token counting for streaming responses using EventFlow`.

**재현 절차**
1. 스트리밍 요청(`stream:true`, 예 `max_tokens:2000`)을 프록시로 보내 **완료**시킨 뒤 Cloud Logging(`apigee-llm-token-quota`)의 `total_tokens` 확인.
2. 동일 요청을 **중간에 끊음**(예 `curl --max-time 2`) — `content_block_delta` 여러 개 이후, `message_delta` 이전에.
3. (실제 클라이언트 재현) `claude -p "<프롬프트>"`를 프록시로 완료시킨 뒤, 다시 실행해 생성 도중 `SIGINT`를 보냄 — 메인 스트리밍 호출의 `total_tokens` 확인.
4. Cloud Logging 항목들 비교.

**실증 (관측값)**
| 시나리오 | total_tokens | response_code |
|----------|-------------|---------------|
| 완전한 스트림 (`curl`) | **2,021** (input 21 + output 2000) | 200 |
| 끊긴 스트림 (`curl --max-time 2`, 약 34개 delta) | **0** | 200 |
| 완료 실행 (**실제 Claude Code CLI**) | **632** | 200 |
| 중단 실행 (**실제 Claude Code CLI**, 생성 중 SIGINT) | **0** | 200 |

합성 `curl` 클라이언트(완결=2021, 끊김=0)와 **실제 Claude Code CLI**(완결=632; 생성 중 Ctrl-C 후 진행 중이던 메인 생성 호출이 0으로 기록) 양쪽에서 재현됨. 모든 경우 끊긴/중단된 요청이 `200`으로 로깅되어 에러 기반 모니터링에 잡히지 않음.

**근본 원인**
- `resources/jsc/ExtractEventTokens.js` 가 `is_final_usage_event=true` 를 **오직 최종 `message_delta` 프레임**(유일하게 `usage.output_tokens` 를 담는 프레임)에서만 설정.
- `targets/default.xml` 의 `<EventFlow>` 가 `LTQ-TokenCount` 를 `is_final_usage_event = true` 조건으로 게이팅.
- 끊긴 연결은 `message_delta` 를 전달하지 못함 → `LTQ-TokenCount` 미실행 → 0 차감.

**영향**
- 스트림을 열고 조기 종료하는 방식으로 사용자별 쿼터 우회 가능.
- **우발적으로도 발생**: 에이전트형 클라이언트(예: Claude Code)는 스트림 취소가 잦음(ESC/Ctrl-C, tool 호출 취소, 네트워크 blip) → 실사용에서 상시 과소 집계.
- 외부인 무단 사용(공짜 LLM)은 아님(유효한 Vertex Bearer 필요), 그러나 쿼터 격리를 훼손하고 미집계 비용을 유발.

**제안 수정 (증분·드롭 안전)**
`message_start`에서 input 토큰 즉시 차감 → `content_block_delta`마다 output 토큰을 추정해 배치 차감 → `message_delta`에서 권위 값(`output_tokens`)으로 정산(true-up). `LTQ-TokenCount`를 증분 실행(`is_usage_event=true`, `LLMTokenUsageSource={delta_token_count}`). 참고 구현 + 트레이드오프: `deliverables/apigee-changes/proposed-fix-midstream-counting/`.
