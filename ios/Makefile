TARGET := iphone:clang:latest:14.0
SDK = iPhoneOS14.5
ARCHS = arm64
INSTALL_TARGET_PROCESSES = Discord
THEOS_PACKAGE_SCHEME = rootless
FINALPACKAGE = 1

include $(THEOS)/makefiles/common.mk

TWEAK_NAME = Endcord

Endcord_FILES = $(wildcard Sources/*.x Sources/*.xm Sources/*.m Sources/*.mm Sources/**/*.x Sources/**/*.xm Sources/**/*.m Sources/**/*.mm)
Endcord_CFLAGS = -fobjc-arc -DPACKAGE_VERSION='@"$(THEOS_PACKAGE_BASE_VERSION)"' -I$(THEOS_PROJECT_DIR)/Headers
Endcord_CCFLAGS = -std=c++17 -Wno-c++11-narrowing -I$(THEOS_PROJECT_DIR)/Headers
Endcord_FRAMEWORKS = Foundation UIKit AVFoundation CoreGraphics CoreText CoreFoundation QuartzCore UniformTypeIdentifiers Security AuthenticationServices UserNotifications LocalAuthentication
Endcord_LDFLAGS = -undefined dynamic_lookup

# The key signed bundle releases are checked with (bundle/scripts/sign-release.mjs). ENDCORD_REQUIRE_SIGNED=1 also refuses
# a published bundle that has no signed release.
ENDCORD_RELEASE_KEY ?= $(shell cat $(THEOS_PROJECT_DIR)/../bundle/release-key.pub)
Endcord_CFLAGS += -DENDCORD_RELEASE_KEY='@"$(ENDCORD_RELEASE_KEY)"'
# Cncord extras (Sources/Extras.m: Face ID lock, glass look, haptics). NOIRC_EXTRAS=0 builds without them
NOIRC_EXTRAS ?= 1
ifeq ($(NOIRC_EXTRAS),1)
Endcord_CFLAGS += -DNOIRC_EXTRAS=1
endif

# Cncord subscription gate (Sources/LicenseGate.m): built in only when both files hold something. license-url.txt is
# the address of the license server, license-key.pub the public key its tokens are checked with
NOIRC_LICENSE_URL ?= $(shell cat $(THEOS_PROJECT_DIR)/license-url.txt 2>/dev/null)
NOIRC_LICENSE_KEY ?= $(shell cat $(THEOS_PROJECT_DIR)/license-key.pub 2>/dev/null)
ifneq ($(strip $(NOIRC_LICENSE_URL)),)
ifneq ($(strip $(NOIRC_LICENSE_KEY)),)
Endcord_CFLAGS += -DNOIRC_LICENSE_URL='@"$(strip $(NOIRC_LICENSE_URL))"' -DNOIRC_LICENSE_KEY='@"$(strip $(NOIRC_LICENSE_KEY))"'
endif
endif

ifdef ENDCORD_REQUIRE_SIGNED
Endcord_CFLAGS += -DENDCORD_REQUIRE_SIGNED=1
endif

# A custom bundle link (loader.json, the recovery menu) is taken only by builds made with this: a developer's, and the
# simulator test's. A release build loads the published, signed bundle only
ifdef ENDCORD_ALLOW_CUSTOM_BUNDLE
Endcord_CFLAGS += -DENDCORD_ALLOW_CUSTOM_BUNDLE=1
endif

# The simulator test's build (Tests/run.sh) downloads the bundle from its own server
ifdef ENDCORD_BUNDLE_URL
Endcord_CFLAGS += -DENDCORD_BUNDLE_URL='@"$(ENDCORD_BUNDLE_URL)"'
endif

include $(THEOS_MAKE_PATH)/tweak.mk

after-stage::
	$(ECHO_NOTHING)find $(THEOS_STAGING_DIR) -name ".DS_Store" -delete$(ECHO_END)
