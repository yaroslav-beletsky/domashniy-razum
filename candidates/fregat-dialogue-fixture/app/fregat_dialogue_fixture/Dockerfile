FROM golang:1.26-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY main.go .
RUN CGO_ENABLED=0 GOTOOLCHAIN=local GOPROXY=off go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o /fixture main.go

FROM scratch
COPY --from=build /fixture /fixture
ENTRYPOINT ["/fixture"]
