import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, PipelineStage, Types } from 'mongoose';
import { CreateOutletDto } from './dto/create-outlet.dto';
import { UpdateOutletDto } from './dto/update-outlet.dto';
import { Outlet, OutletDocument } from './entities/outlet.entity';
import { QueryOutletDto } from './dto/query-outlet.dto';
import { FindAllOutletsResult } from './interface/query-outlet.interface';
import {
  OutletByQrTokenResult,
  OutletWithReviewMetrics,
} from './interface/outlet.interface';
import { generateOutletQrToken } from '../../util/outlet-qr-token.util';
import { Form, FormDocument } from '../forms/entities/form.entity';
import {
  OutletTable,
  OutletTableDocument,
} from '../outlet-table/entities/outlet-table.entity';

@Injectable()
export class OutletService {
  constructor(
    @InjectModel(Outlet.name) private outletModel: Model<OutletDocument>,
    @InjectModel(Form.name) private formModel: Model<FormDocument>,
    @InjectModel(OutletTable.name)
    private outletTableModel: Model<OutletTableDocument>,
  ) {}

  private getOrderedQuestionStages(): PipelineStage[] {
    return [
      {
        $unwind: {
          path: '$questions',
          includeArrayIndex: 'questionIndex',
          preserveNullAndEmptyArrays: true,
        },
      },
      {
        $addFields: {
          questionLookupId: { $ifNull: ['$questions.question', '$questions'] },
          questionOrder: { $ifNull: ['$questions.order', '$questionIndex'] },
        },
      },
      {
        $lookup: {
          from: 'questions',
          localField: 'questionLookupId',
          foreignField: '_id',
          as: 'questionDoc',
        },
      },
      {
        $unwind: { path: '$questionDoc', preserveNullAndEmptyArrays: true },
      },
      { $addFields: { 'questionDoc.order': '$questionOrder' } },
      { $sort: { 'questionDoc.order': 1 } },
      {
        $group: {
          _id: '$_id',
          doc: { $first: '$$ROOT' },
          questions: { $push: '$questionDoc' },
        },
      },
      {
        $replaceRoot: {
          newRoot: {
            $mergeObjects: ['$doc', { questions: '$questions' }],
          },
        },
      },
      {
        $addFields: {
          questions: {
            $filter: {
              input: '$questions',
              cond: { $ne: [{ $ifNull: ['$$this._id', null] }, null] },
            },
          },
        },
      },
      {
        $project: {
          questionDoc: 0,
          questionIndex: 0,
          questionLookupId: 0,
          questionOrder: 0,
        },
      },
    ];
  }

  async create(createOutletDto: CreateOutletDto): Promise<Outlet> {
    const _id = new Types.ObjectId();
    const qrToken = generateOutletQrToken(_id.toString());
    const createdOutlet = new this.outletModel({
      ...createOutletDto,
      _id,
      qrToken,
    });
    return createdOutlet.save();
  }

  async findAll(query: QueryOutletDto): Promise<FindAllOutletsResult> {
    try {
      const page = query.page ?? 1;
      const limit = query.limit;
      const skip = limit ? (page - 1) * limit : 0;

      const matchStage: Record<string, unknown> = { isDeleted: false };
      if (query.name) {
        matchStage.name = { $regex: query.name, $options: 'i' };
      }
      if (query.outletType) {
        matchStage.outletType = new Types.ObjectId(query.outletType);
      }

      const dataPipeline = [
        {
          $lookup: {
            from: 'users',
            localField: 'managerIds',
            foreignField: '_id',
            as: 'managerIds',
            pipeline: [{ $project: { name: 1 } }],
          },
        },
        {
          $lookup: {
            from: 'outlettypes',
            localField: 'outletType',
            foreignField: '_id',
            as: 'outletType',
            // Deleted (retired) types are still shown on the outlets that use
            // them; they are only hidden from the type picker.
            pipeline: [{ $project: { _id: 1, name: 1 } }],
          },
        },
        {
          $unwind: {
            path: '$outletType',
            preserveNullAndEmptyArrays: true,
          },
        },
        {
          $lookup: {
            from: 'products',
            let: { menuProductIds: '$menuItems.productId' },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $in: ['$_id', { $ifNull: ['$$menuProductIds', []] }],
                  },
                },
              },
              { $project: { _id: 1, name: 1 } },
            ],
            as: '_productsLookup',
          },
        },
        {
          $addFields: {
            menuItems: {
              $map: {
                input: { $ifNull: ['$menuItems', []] },
                as: 'mi',
                in: {
                  $mergeObjects: [
                    '$$mi',
                    {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: '$_productsLookup',
                            as: 'p',
                            cond: { $eq: ['$$p._id', '$$mi.productId'] },
                          },
                        },
                        0,
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        ...this.reviewMetricsStages(),
        {
          $project: {
            _productsLookup: 0,
            _reviewMetrics: 0,
            'menuItems.productId': 0,
          },
        },
        ...(limit ? [{ $skip: skip }, { $limit: limit }] : []),
      ];

      const [result] = await this.outletModel
        .aggregate<{
          data: OutletWithReviewMetrics[];
          totalCount: [{ count: number }];
        }>([
          { $match: matchStage },
          {
            $facet: {
              data: dataPipeline,
              totalCount: [{ $count: 'count' }],
            },
          },
        ])
        .exec();

      const total = result.totalCount[0]?.count ?? 0;
      const effectiveLimit = limit ?? total;

      return {
        data: result.data,
        meta: {
          total,
          currentPage: limit ? page : 1,
          hasPrevPage: limit ? page > 1 : false,
          hasNextPage: limit ? page * limit < total : false,
          limit: effectiveLimit,
        },
      };
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw new InternalServerErrorException(
        err instanceof Error ? err.message : 'Failed to fetch outlets',
      );
    }
  }

  /**
   * Adds `rating` (average overall rating, 1 decimal) and `totalFeedback`
   * (number of reviews) to each outlet, counting non-deleted reviews.
   */
  private reviewMetricsStages(): PipelineStage.FacetPipelineStage[] {
    return [
      {
        $lookup: {
          from: 'reviews',
          let: { outletIdAsString: { $toString: '$_id' } },
          pipeline: [
            {
              $match: {
                isDeleted: false,
                $expr: {
                  $eq: [
                    {
                      $convert: {
                        input: '$outletId',
                        to: 'string',
                        onError: '',
                        onNull: '',
                      },
                    },
                    '$$outletIdAsString',
                  ],
                },
              },
            },
            {
              $group: {
                _id: null,
                totalFeedback: { $sum: 1 },
                avgOverallRating: { $avg: '$overallRating' },
              },
            },
            {
              $project: {
                _id: 0,
                totalFeedback: 1,
                rating: {
                  $round: [{ $ifNull: ['$avgOverallRating', 0] }, 1],
                },
              },
            },
          ],
          as: '_reviewMetrics',
        },
      },
      {
        $addFields: {
          rating: {
            $ifNull: [{ $arrayElemAt: ['$_reviewMetrics.rating', 0] }, 0],
          },
          totalFeedback: {
            $ifNull: [
              { $arrayElemAt: ['$_reviewMetrics.totalFeedback', 0] },
              0,
            ],
          },
        },
      },
    ];
  }

  async findOne(id: string): Promise<Outlet> {
    const outlet = await this.outletModel
      .findOne({ _id: id, isDeleted: false })
      .exec();
    if (!outlet) {
      throw new NotFoundException(`Outlet with ID ${id} not found`);
    }
    return outlet;
  }

  /** One outlet with its review rating and count, as the outlet list has them. */
  async findOneWithReviewMetrics(
    id: string,
  ): Promise<
    Outlet & { rating: number; totalFeedback: number; outletTypeName?: string }
  > {
    const outlet = await this.findOne(id);
    const [metrics] = await this.outletModel
      .aggregate<{
        rating: number;
        totalFeedback: number;
        outletTypeName?: string;
      }>([
        { $match: { _id: (outlet as OutletDocument)._id } },
        ...this.reviewMetricsStages(),
        // The type's name, even if the type has since been deleted (retired).
        {
          $lookup: {
            from: 'outlettypes',
            localField: 'outletType',
            foreignField: '_id',
            pipeline: [{ $project: { _id: 0, name: 1 } }],
            as: '_outletType',
          },
        },
        {
          $project: {
            _id: 0,
            rating: 1,
            totalFeedback: 1,
            outletTypeName: { $arrayElemAt: ['$_outletType.name', 0] },
          },
        },
      ])
      .exec();
    return {
      ...(outlet as OutletDocument).toObject(),
      rating: metrics?.rating ?? 0,
      totalFeedback: metrics?.totalFeedback ?? 0,
      outletTypeName: metrics?.outletTypeName,
    };
  }

  async findByQrToken(qrToken: string): Promise<OutletByQrTokenResult> {
    const token = qrToken?.trim() ?? '';
    if (!token) {
      throw new NotFoundException('Outlet not found');
    }

    let outlet = await this.outletModel
      .findOne({ qrToken: token, isDeleted: false })
      .exec();

    let table: { _id: string; name: string } | null = null;

    if (!outlet) {
      const outletTable = await this.outletTableModel
        .findOne({ tableToken: token, isDeleted: false })
        .exec();
      if (!outletTable) {
        throw new NotFoundException('Outlet not found');
      }
      table = {
        _id: outletTable._id.toString(),
        name: outletTable.name,
      };
      const outletId = new Types.ObjectId(String(outletTable.outletId));
      outlet = await this.outletModel
        .findOne({ _id: outletId, isDeleted: false })
        .exec();
      if (!outlet) {
        throw new NotFoundException('Outlet not found');
      }
    }

    let form: FormDocument | null = null;
    if (outlet.formId) {
      const forms = await this.formModel
        .aggregate<FormDocument>([
          {
            $match: {
              _id: new Types.ObjectId(outlet.formId),
              isDeleted: false,
            },
          },
          ...this.getOrderedQuestionStages(),
        ])
        .exec();
      form = (forms[0] as unknown as FormDocument) ?? null;
    }
    return {
      _id: outlet._id.toString(),
      name: outlet.name,
      address: outlet.address ?? null,
      form: form ? (form as unknown as OutletByQrTokenResult['form']) : null,
      ...(table && { table }),
    };
  }

  async update(id: string, updateOutletDto: UpdateOutletDto): Promise<Outlet> {
    const existingOutlet = await this.outletModel
      .findOneAndUpdate({ _id: id, isDeleted: false }, updateOutletDto, {
        new: true,
      })
      .exec();

    if (!existingOutlet) {
      throw new NotFoundException(`Outlet with ID ${id} not found`);
    }
    return existingOutlet;
  }

  async remove(id: string): Promise<Outlet> {
    const deletedOutlet = await this.outletModel
      .findOneAndUpdate(
        { _id: id, isDeleted: false },
        { isDeleted: true },
        { new: true },
      )
      .exec();

    if (!deletedOutlet) {
      throw new NotFoundException(`Outlet with ID ${id} not found`);
    }
    return deletedOutlet;
  }
}
