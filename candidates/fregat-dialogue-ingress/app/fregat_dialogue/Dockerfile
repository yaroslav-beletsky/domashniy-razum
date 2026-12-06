FROM --platform=$BUILDPLATFORM golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY main.go provision.go panel.html panel.js panel.css ./
ARG TARGETARCH
RUN GOOS=linux GOARCH="$TARGETARCH" CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o /dialogue main.go provision.go

FROM scratch
COPY --from=build /dialogue /dialogue
ENTRYPOINT ["/dialogue"]
