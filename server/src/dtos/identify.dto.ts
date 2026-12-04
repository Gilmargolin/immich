import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class IdentifyResultDto {
  @ApiProperty()
  scientificName!: string;

  @ApiPropertyOptional({ nullable: true, type: 'string' })
  commonName!: string | null;

  @ApiProperty()
  iconicTaxon!: string;

  @ApiPropertyOptional({ nullable: true, type: 'string' })
  wikiUrl!: string | null;

  @ApiProperty()
  score!: number;

  @ApiPropertyOptional({ nullable: true, type: 'string' })
  photoUrl!: string | null;
}

/** The group iNaturalist is sure of (e.g. "Hawks, Eagles, and Kites") when it isn't sure of the species. */
export class IdentifyGroupDto {
  @ApiProperty()
  scientificName!: string;

  @ApiPropertyOptional({ nullable: true, type: 'string' })
  commonName!: string | null;

  @ApiProperty()
  score!: number;
}

export class IdentifyResponseDto {
  @ApiProperty({ type: [IdentifyResultDto] })
  results!: IdentifyResultDto[];

  @ApiProperty({ description: "Whether the asset's location was sent, so the results favour what lives there" })
  located!: boolean;

  @ApiPropertyOptional({ type: IdentifyGroupDto, nullable: true })
  commonAncestor!: IdentifyGroupDto | null;
}
