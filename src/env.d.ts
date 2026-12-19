/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    /** true when the visitor is outside New Zealand: serve the version without NZ personal details */
    overseas: boolean;
  }
}
