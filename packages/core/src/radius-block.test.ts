import { describe, it, expect } from "vitest";
import {
  isRadiusDestination,
  assertNotRadiusDestination,
  RadiusDisabledError,
  RADIUS_CHAIN_IDS,
} from "./radius-block";

describe("radius-block", () => {
  describe("isRadiusDestination", () => {
    it("flags dst label 'radius' (any case)", () => {
      expect(isRadiusDestination({ dst: "radius" })).toBe(true);
      expect(isRadiusDestination({ dst: "Radius" })).toBe(true);
      expect(isRadiusDestination({ toChain: " RADIUS " })).toBe(true);
    });

    it("flags Radius chain ids (number or string)", () => {
      expect(isRadiusDestination({ chainId: 723487 })).toBe(true);
      expect(isRadiusDestination({ chainId: "72344" })).toBe(true);
    });

    it("flags Radius contract addresses in any field (case-insensitive)", () => {
      expect(
        isRadiusDestination({ addresses: ["0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb"] }),
      ).toBe(true);
      expect(
        isRadiusDestination({ recipient: "0xd6b99696c2a1363b30b47b850027d38fe177fc55" }),
      ).toBe(true);
    });

    it("allows Base destinations", () => {
      expect(isRadiusDestination({ dst: "base" })).toBe(false);
      expect(isRadiusDestination({ chainId: 8453 })).toBe(false);
      expect(
        isRadiusDestination({ recipient: "0xfdcC3dd6671eaB0709A4C0f3F53De9a333d80798" }),
      ).toBe(false);
    });

    it("ignores empty / nullish input", () => {
      expect(isRadiusDestination({})).toBe(false);
      expect(isRadiusDestination({ dst: null, chainId: null, recipient: undefined })).toBe(false);
    });
  });

  describe("assertNotRadiusDestination", () => {
    it("throws RadiusDisabledError for a Radius destination", () => {
      expect(() => assertNotRadiusDestination({ dst: "radius" })).toThrow(RadiusDisabledError);
      try {
        assertNotRadiusDestination({ chainId: 723487 });
      } catch (e) {
        expect((e as RadiusDisabledError).code).toBe("radius_disabled");
      }
    });

    it("is a no-op for Base destinations", () => {
      expect(() => assertNotRadiusDestination({ dst: "base", chainId: 8453 })).not.toThrow();
    });
  });

  it("exposes both Radius chain ids", () => {
    expect(RADIUS_CHAIN_IDS.has(723487)).toBe(true);
    expect(RADIUS_CHAIN_IDS.has(72344)).toBe(true);
  });
});
