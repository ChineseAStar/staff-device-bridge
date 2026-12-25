SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.ONESHELL:

GO ?= go
OUT ?= dist/staff-device-usb-linux-amd64
export GO OUT GO_LICENSE
export LC_ALL := C
override export GOWORK := off
override export GOTOOLCHAIN := local
override export GOPROXY := off
override export GONOPROXY := none
override export GOFLAGS :=
override export GOOS := linux
override export GOARCH := amd64
override export GOAMD64 := v1
override export CGO_ENABLED := 0

.PHONY: package
package:
	@umask 022
	[[ -n $$OUT && ! -e $$OUT && ! -L $$OUT ]] || { echo "请指定不存在的 OUT 目录：$$OUT" >&2; exit 1; }
	mkdir -p -- "$$(dirname -- "$$OUT")"
	stage=$$(mktemp -d -- "$$OUT.tmp.XXXXXXXX")
	trap 'rm -rf -- "$$stage"' EXIT
	"$$GO" build -mod=readonly -buildvcs=false -trimpath -o "$$stage/staff-device-usb" .
	install -m 0755 install.sh "$$stage/"
	install -m 0644 staff-device-usb.service README.md ../LICENSE "$$stage/"

	# 只按本次目标的实际依赖收集许可，不打入缓存路径或测试依赖。
	"$$GO" list -mod=readonly -deps -f '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}' . \
		| sed '/^$$/d' | sort -u > "$$stage/.modules"
	version=$$("$$GO" env GOVERSION)
	goroot=$$("$$GO" env GOROOT)
	license=$${GO_LICENSE:-$$goroot/LICENSE}
	if [[ -z $${GO_LICENSE:-} && ! -s $$license && $$version =~ ^go([0-9]+\.[0-9]+) ]]; then
		license="$$goroot/../../share/doc/golang-$${BASH_REMATCH[1]}-go/copyright"
	fi
	[[ -f $$license && -s $$license ]] || { echo '找不到 Go 许可，请显式指定 GO_LICENSE' >&2; exit 1; }
	{
		printf 'Go toolchain and standard library (%s)\n\n' "$$version"
		cat -- "$$license"
		while read -r module release dir; do
			[[ -f $$dir/LICENSE && -s $$dir/LICENSE ]] || { echo "缺少许可：$$module $$release" >&2; exit 1; }
			for file in LICENSE NOTICE PATENTS; do
				[[ -f $$dir/$$file ]] || continue
				printf '\n\n%s %s — %s\n\n' "$$module" "$$release" "$$file"
				cat -- "$$dir/$$file"
			done
		done < "$$stage/.modules"
	} > "$$stage/THIRD_PARTY_NOTICES.txt"
	rm -- "$$stage/.modules"
	(cd -- "$$stage" && sha256sum staff-device-usb staff-device-usb.service install.sh README.md LICENSE THIRD_PARTY_NOTICES.txt > SHA256SUMS)
	chmod 0755 "$$stage"
	mv -nT -- "$$stage" "$$OUT"
	[[ ! -d $$stage ]]
	trap - EXIT
	printf '交付目录：%s\n' "$$OUT"
